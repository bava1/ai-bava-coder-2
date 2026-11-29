const { copyFileSync, mkdirSync } = require('node:fs');
const { dirname } = require('node:path');

for (const relative of ['index.html', 'styles/app.css', 'windows/approval/approval.html']) {
  const target = `dist/frontend/${relative}`;
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(`src/frontend/${relative}`, target);
}
copyFileSync('node_modules/@highlightjs/cdn-assets/highlight.min.js', 'dist/frontend/highlight.min.js');
copyFileSync('node_modules/@highlightjs/cdn-assets/styles/github-dark.min.css', 'dist/frontend/highlight.css');
copyFileSync('node_modules/@highlightjs/cdn-assets/styles/github.min.css', 'dist/frontend/highlight-light.css');
copyFileSync('node_modules/@highlightjs/cdn-assets/LICENSE', 'dist/frontend/highlight-LICENSE');
