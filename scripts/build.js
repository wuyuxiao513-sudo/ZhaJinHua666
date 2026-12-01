import { cpSync, mkdirSync, readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
for (const file of ['server/index.js', 'server/game.js', 'server/ranking.js', 'public/app.js']) {
  execFileSync(process.execPath, ['--check', resolve(root, file)], { stdio: 'inherit' });
}
const html = readFileSync(resolve(root, 'public/index.html'), 'utf8');
if (!html.includes('viewport') || !html.includes('lang="zh')) throw new Error('页面需要中文语言标记和手机视口配置');
mkdirSync(resolve(root, 'dist'), { recursive: true });
for (const file of ['index.html', 'app.js', 'styles.css', 'favicon.svg']) cpSync(resolve(root, 'public', file), resolve(root, 'dist', file));
console.log('构建完成：dist/，使用 npm start 启动网页与 WebSocket 服务。');
