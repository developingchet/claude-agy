#!/usr/bin/env node
// Stand-in for the gemini CLI in the offline tests; see fake-cli.mjs.
import { runFake } from './fake-cli.mjs';

runFake('gemini');
