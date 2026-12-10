@echo off
rem alldot 行情快照：盘前/盘后各一次，charlie 发飞书。日志滚 7 天自己覆盖不做了，追加即可。
cd /d C:\Users\user\Documents\研究\dot
if not exist logs mkdir logs
node build\tools\market-digest.mjs --push >> logs\market-digest.log 2>&1
