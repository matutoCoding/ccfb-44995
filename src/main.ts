import './styles.css';
import { App } from './ui/app';

const app = new App();
app.init().catch((e) => {
  console.error(e);
  const msg = document.getElementById('boot-msg');
  if (msg) msg.textContent = `启动失败:${e instanceof Error ? e.message : String(e)}`;
});
