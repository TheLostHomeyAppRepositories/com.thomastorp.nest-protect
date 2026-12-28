'use strict';

// Makes one folder and one zip per browser under dist/. The code is shared; only
// the manifest differs. Firefox wants the manifest under the name manifest.json,
// so it is copied in with the right name instead of us keeping two almost
// identical folders in sync by hand.
//
//   node build.js
//
// The zip is made with tar, not PowerShell's Compress-Archive: that writes
// backslashes in the paths on Windows PowerShell 5.1, and then addons.mozilla.org
// rejects the package because icons\icon16.png does not exist.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = __dirname;
const DIST = path.join(ROOT, 'dist');
const FILES = ['background.js', 'shared.js', 'popup.html', 'popup.js'];
const ICONS = ['icon16.png', 'icon32.png', 'icon48.png', 'icon128.png'];

const TARGETS = [
  { name: 'chrome', manifest: 'manifest.json' },
  { name: 'firefox', manifest: 'manifest.firefox.json' },
];

function build({ name, manifest }) {
  const dir = path.join(DIST, name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, 'icons'), { recursive: true });

  for (const file of FILES) fs.copyFileSync(path.join(ROOT, file), path.join(dir, file));
  for (const icon of ICONS) fs.copyFileSync(path.join(ROOT, 'icons', icon), path.join(dir, 'icons', icon));
  fs.copyFileSync(path.join(ROOT, manifest), path.join(dir, 'manifest.json'));

  const { version } = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const zip = path.join(DIST, `nest-protect-setup-helper-${name}-${version}.zip`);
  fs.rmSync(zip, { force: true });
  // Windows' own bsdtar can write zip. GNU tar from Git Bash cannot, and reads "C:"
  // in an absolute path as a remote machine; hence both a fixed path to the tool and
  // a relative path to the zip file.
  const tar = process.platform === 'win32'
    ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
    : 'tar';
  execFileSync(tar, ['-a', '-c', '-f', path.relative(dir, zip), 'manifest.json', ...FILES, 'icons'], { cwd: dir });

  console.log(`${name.padEnd(8)} ${version}  ${path.relative(ROOT, dir)}  ${path.relative(ROOT, zip)}`);
}

fs.mkdirSync(DIST, { recursive: true });
TARGETS.forEach(build);
