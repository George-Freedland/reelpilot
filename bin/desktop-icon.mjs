#!/usr/bin/env node
// Puts a ReelPilot icon on the Desktop. Clicking it starts ReelPilot in the
// background if it is not running yet, then opens it in the browser.
//   npm run desktop-icon            create or refresh the icon
//   npm run desktop-icon -- --remove
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 4747);
const URL_ = `http://127.0.0.1:${PORT}`;
const desktop = path.join(os.homedir(), 'Desktop');
const remove = process.argv.includes('--remove');
const sh = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

if (!fs.existsSync(desktop)) {
  console.error(`There is no Desktop folder at ${desktop}.`);
  process.exit(1);
}

const targets = {
  darwin: path.join(desktop, 'ReelPilot.app'),
  win32: path.join(desktop, 'ReelPilot.bat'),
  linux: path.join(desktop, 'reelpilot.desktop'),
};
const target = targets[process.platform];
if (!target) {
  console.error(`Desktop icons are not set up for ${process.platform}. Start ReelPilot with "npm start" instead.`);
  process.exit(1);
}
if (remove) {
  fs.rmSync(target, { recursive: true, force: true });
  console.log(`Removed ${target}`);
  process.exit(0);
}

// The launcher: start the server if nothing answers yet, then open the page.
// A desktop icon starts with a bare PATH, so the one from this shell (where
// node and ffmpeg were found) is written in.
const launcher = `#!/bin/bash
export PATH=${sh(process.env.PATH || '/usr/bin:/bin')}
export PORT=${PORT}
ROOT=${sh(ROOT)}
if ! curl -s -o /dev/null --max-time 2 ${sh(`${URL_}/`)}; then
  cd "$ROOT" || exit 1
  mkdir -p data
  nohup ${sh(process.execPath)} server/index.js >> data/server.log 2>&1 &
  for _ in $(seq 1 60); do curl -s -o /dev/null --max-time 1 ${sh(`${URL_}/`)} && break; sleep 0.5; done
fi
OPEN_CMD ${sh(URL_)}
`;

if (process.platform === 'darwin') {
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(path.join(target, 'Contents', 'MacOS'), { recursive: true });
  fs.mkdirSync(path.join(target, 'Contents', 'Resources'), { recursive: true });
  fs.writeFileSync(path.join(target, 'Contents', 'MacOS', 'ReelPilot'), launcher.replace('OPEN_CMD', 'open'), { mode: 0o755 });
  fs.copyFileSync(path.join(ROOT, 'assets', 'ReelPilot.icns'), path.join(target, 'Contents', 'Resources', 'ReelPilot.icns'));
  fs.writeFileSync(path.join(target, 'Contents', 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>ReelPilot</string>
  <key>CFBundleDisplayName</key><string>ReelPilot</string>
  <key>CFBundleIdentifier</key><string>local.reelpilot.launcher</string>
  <key>CFBundleExecutable</key><string>ReelPilot</string>
  <key>CFBundleIconFile</key><string>ReelPilot</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>LSUIElement</key><true/>
</dict></plist>
`);
} else if (process.platform === 'linux') {
  const script = path.join(ROOT, 'data', 'launch.sh');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, launcher.replace('OPEN_CMD', 'xdg-open'), { mode: 0o755 });
  fs.writeFileSync(target, `[Desktop Entry]\nType=Application\nName=ReelPilot\nComment=Start ReelPilot and open it in the browser\nExec=${script}\nIcon=${path.join(ROOT, 'assets', 'icon.png')}\nTerminal=false\n`, { mode: 0o755 });
} else {
  fs.writeFileSync(target, `@echo off\r\ncall "${path.join(ROOT, 'Start ReelPilot.bat')}"\r\n`);
}

console.log(`Created ${target}`);
console.log(process.platform === 'win32'
  ? 'Double-click it to start ReelPilot. Keep its window open while you use the app.'
  : 'Click it to start ReelPilot and open it in your browser. To stop ReelPilot, use Settings → Stop ReelPilot.');
console.log('If you move the ReelPilot folder, run this command again.');
