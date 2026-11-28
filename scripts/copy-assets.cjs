const { copyFileSync } = require('node:fs');

for (const filename of ['index.html', 'approval.html', 'styles.css']) {
  copyFileSync(`src/renderer/${filename}`, `dist/renderer/${filename}`);
}
copyFileSync('node_modules/@highlightjs/cdn-assets/highlight.min.js', 'dist/renderer/highlight.min.js');
copyFileSync('node_modules/@highlightjs/cdn-assets/styles/github-dark.min.css', 'dist/renderer/highlight.css');
copyFileSync('node_modules/@highlightjs/cdn-assets/styles/github.min.css', 'dist/renderer/highlight-light.css');
copyFileSync('node_modules/@highlightjs/cdn-assets/LICENSE', 'dist/renderer/highlight-LICENSE');
