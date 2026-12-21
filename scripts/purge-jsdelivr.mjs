#!/usr/bin/env node
/**
 * 通知 jsDelivr 刷新 0xfits/sign@main 下 strategy.json 的 CDN 缓存。
 *
 * jsDelivr 对分支（@main）有最长 12 小时缓存；sign 仓 push 后立即执行本脚本，
 * 前端下一次 fetch 就能读到新内容。
 *
 * 用法：npm run strategy:purge
 */
const FILES = ['strategy.json'];

const run = async () => {
  let ok = 0;
  for (const file of FILES) {
    const url = `https://purge.jsdelivr.net/gh/0xfits/sign@main/${file}`;
    try {
      const res = await fetch(url);
      const text = (await res.text()).slice(0, 300);
      console.log(`${res.status} ${url}  ${text.replace(/\s+/g, ' ')}`);
      if (res.ok) ok += 1;
    } catch (err) {
      console.error(`ERR ${url}  ${err.message}`);
    }
  }
  process.exit(ok === FILES.length ? 0 : 1);
};

run();
