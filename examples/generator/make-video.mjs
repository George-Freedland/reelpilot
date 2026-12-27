#!/usr/bin/env node
// A minimal video generator for ReelPilot, to copy and change.
//
// A generator is any program that answers two commands (see "Your own video
// generator" in the README):
//
//   node make-video.mjs describe                     -> prints what it can make, as JSON
//   node make-video.mjs make <brief.json> <out.mp4>  -> makes one video
//
// This one makes a plain colour card with ffmpeg. A real generator would drive
// your own tool here: a game's recording studio, a template renderer, a camera.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const COLOURS = { night: '0x101828', forest: '0x0b3d2e', sunset: '0xb4532a' };

const [command, briefFile, outFile] = process.argv.slice(2);

if (command === 'describe') {
  console.log(JSON.stringify({
    name: 'Colour cards',
    about: 'Makes a short vertical clip that is one plain colour. It only shows how a generator is wired up.',
    input: 'A JSON object: {"colour": one of the names in colours, "seconds": a number from 2 to 30}',
    colours: Object.keys(COLOURS),
  }));
} else if (command === 'make') {
  const brief = JSON.parse(fs.readFileSync(briefFile, 'utf8'));
  const colour = COLOURS[brief.studio?.colour];
  if (!colour) throw new Error(`Unknown colour "${brief.studio?.colour}". Choose one of: ${Object.keys(COLOURS).join(', ')}`);
  const seconds = Math.max(2, Math.min(30, Number(brief.studio.seconds) || 5));
  console.log(`Making a ${seconds}-second ${brief.studio.colour} card for "${brief.title}"`);
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=${colour}:s=540x960:r=30:d=${seconds}`, '-pix_fmt', 'yuv420p', outFile]);
  console.log('Done');
} else {
  console.error('Usage: make-video.mjs describe | make <brief.json> <out.mp4>');
  process.exit(2);
}
