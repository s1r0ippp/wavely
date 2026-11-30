const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '../../../');

test('OSD creation stays off the Windows WebView UI thread', () => {
  const main = fs.readFileSync(path.join(root, 'rust-player/src/main.rs'), 'utf8');
  const osd = fs.readFileSync(path.join(root, 'rust-player/src/osd.rs'), 'utf8');
  assert.match(main, /async fn show_shortcut_osd[\s\S]*?blocking\(move \|\| osd::show/);
  assert.match(main, /async fn osd_ready[\s\S]*?blocking\(move \|\| osd::ready/);
  assert.match(main, /async fn window_action/);
  assert.doesNotMatch(osd, /run_on_main_thread/);
  assert.match(osd, /static OPERATIONS: Mutex/);
});
