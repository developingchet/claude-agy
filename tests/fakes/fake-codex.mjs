#!/usr/bin/env node
// Stand-in for the codex CLI in the offline tests; see fake-cli.mjs.
import { runFake } from './fake-cli.mjs';

runFake('codex');
