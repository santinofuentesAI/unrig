#!/usr/bin/env node
import { runCliAsync } from "../src/cli/main.mjs";

const code = await runCliAsync(process.argv.slice(2));
process.exitCode = code;
