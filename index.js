#!/usr/bin/env node

import CDP from 'chrome-remote-interface';
import yargs from 'yargs/yargs';
import { hideBin } from 'yargs/helpers';
import chalk from 'chalk';
import fs from 'fs';
import path from 'path';

import util from 'util';

const argv = yargs(hideBin(process.argv))
  .option('port', {
    alias: 'p',
    type: 'number',
    description: 'Chrome remote debugging port',
    default: 9222,
  })
  .option('output', {
    alias: 'o',
    type: 'string',
    description: 'Path to output file',
  })
  .option('url', {
    alias: 'u',
    type: 'string',
    description: 'Partial URL to match (e.g. localhost:3000)',
  })
  .option('exclude-levels', {
    alias: 'x',
    type: 'array',
    description: 'Log levels to exclude (e.g. debug, info, warning)',
    default: [],
  })
  .help()
  .parse();

const outputStream = argv.output
  ? (() => {
      const outputPath = path.resolve(process.cwd(), argv.output);
      // Check if the path is a directory
      if (fs.existsSync(outputPath) && fs.statSync(outputPath).isDirectory()) {
        console.error(chalk.red(`Error: --output must be a file path, not a directory: ${outputPath}`));
        process.exit(1);
      }
      return fs.createWriteStream(outputPath, { flags: 'a' });
    })()
  : process.stdout;

function formatLog(type, args, timestamp) {
  const timeStr = new Date(timestamp).toISOString();
  const useColors = !argv.output; // Only use colors for stdout
  const isFile = !!argv.output; // Are we writing to a file?
  
  const argsStr = args.map(arg => {
    if (arg.type === 'string') return arg.value;
    if (arg.value !== undefined) {
      return typeof arg.value === 'object' 
        ? util.inspect(arg.value, { 
            colors: useColors, 
            depth: null, 
            compact: isFile, // Compact for files, pretty for terminal
            breakLength: isFile ? Infinity : 80 
          }) 
        : arg.value;
    }
    if (arg.description) return arg.description;
    return util.inspect(arg, { 
      colors: useColors, 
      depth: null, 
      compact: isFile, 
      breakLength: isFile ? Infinity : 80 
    });
  }).join(' ');

  let levelColor = useColors ? chalk.white : (x => x);
  if (type === 'error') levelColor = useColors ? chalk.red : (x => x);
  if (type === 'warning') levelColor = useColors ? chalk.yellow : (x => x);
  if (type === 'info') levelColor = useColors ? chalk.blue : (x => x);

  const timeColor = useColors ? chalk.gray : (x => x);
  return `[${timeColor(timeStr)}] ${levelColor(type.toUpperCase())}: ${argsStr}\n`;
}

async function main() {
  let client;
  try {
    let target;
    if (argv.url) {
      const targets = await CDP.List({ port: argv.port });
      target = targets.find(t => t.url.includes(argv.url));
      if (!target) {
        console.error(chalk.red(`No tab found matching URL: ${argv.url}`));
        process.exit(1);
      }
      console.log(chalk.green(`Found target: ${target.url}`));
    }

    client = await CDP({ 
      port: argv.port,
      target: target ? target.id : undefined 
    });
    
    const { Runtime } = client;

    await Runtime.enable();

    console.log(chalk.green(`Connected to Chrome on port ${argv.port}`));
    if (argv.output) {
      console.log(chalk.green(`Writing logs to ${argv.output}`));
    }

    Runtime.consoleAPICalled(async (entry) => {
      const { type, args, timestamp } = entry;
      
      // Skip excluded log levels
      if (argv.excludeLevels.includes(type)) {
        return;
      }
      
      const resolvedArgs = await Promise.all(args.map(async (arg) => {
        if (arg.objectId) {
          try {
            // 1. Try to get the value directly
            try {
              const result = await Runtime.callFunctionOn({
                objectId: arg.objectId,
                functionDeclaration: 'function() { return this; }',
                returnByValue: true,
              });

              if (result.result && result.result.value !== undefined) {
                // console.log('DEBUG: Resolved via direct value');
                return { value: result.result.value };
              }
            } catch (e) {
              // Ignore direct resolution errors, but log them for debugging if needed
              // process.stderr.write(chalk.yellow(`Direct resolution failed: ${e.message}\n`));
            }

            // 2. Use preview if available (fallback)
            if (arg.preview) {
                // console.log('DEBUG: Resolved via preview (fallback)');
                const previewObj = arg.preview.subtype === 'array' ? [] : {};
                if (arg.preview.properties) {
                    arg.preview.properties.forEach(p => {
                        if (arg.preview.subtype === 'array') {
                            if (!isNaN(p.name)) {
                                previewObj[parseInt(p.name)] = p.value || p.type;
                            }
                        } else {
                            previewObj[p.name] = p.value || p.type;
                        }
                    });
                }
                return { value: previewObj };
            }
            
            // 3. Give up
            // console.log('DEBUG: Failed to resolve, returning raw');
            return { value: arg };
          } catch (err) {
             process.stderr.write(chalk.red(`Unexpected error during resolution: ${err.message}\n`));
             return { value: arg };
          }
        }
        return arg;
      }));

      const logLine = formatLog(type, resolvedArgs, timestamp);
      outputStream.write(logLine);
    });

    Runtime.exceptionThrown((entry) => {
      const { exceptionDetails, timestamp } = entry;
      const { text, exception, url, lineNumber, columnNumber } = exceptionDetails;
      const timeStr = new Date(timestamp).toISOString();
      
      let exceptionStr = text;
      if (exception && exception.description) {
        exceptionStr += ` ${exception.description}`;
      }
      if (url) {
        exceptionStr += ` at ${url}:${lineNumber}:${columnNumber}`;
      }

      const logLine = `[${chalk.gray(timeStr)}] ${chalk.red('EXCEPTION')}: ${exceptionStr}\n`;
      outputStream.write(logLine);
    });

  } catch (err) {
    console.error(chalk.red('Error connecting to Chrome:'), err.message);
    console.error(chalk.yellow('Make sure Chrome is running with --remote-debugging-port=' + argv.port));
    process.exit(1);
  }
}

main();
