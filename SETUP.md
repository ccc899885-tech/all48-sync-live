# all48-sync-live

中频同步域：成员档案 / 直播 / 弹幕 / 房间 / 小房间（5~15 分钟级）

## 工作流
- sync.yml
- live-now.yml
- live-gift-win.yml
- perf.yml
- lv.yml
- roommsg.yml
- smallroom.yml

## 需要的 Actions secrets
- INGEST_TOKEN
- LV_TOKEN
- POCKET48_TOKEN
- SCRAPE_PROXY

## 需要的 Actions variables
- PERF_PAGE_ANCHOR
- SITE_URL
- WORKER_URL

## 建仓并推送
```bash
cd all48-sync-live
git init -b main
git add . && git commit -m 'init split repo'
git remote add origin https://github.com/ccc899885-tech/all48-sync-live.git
git push -u origin main
```
