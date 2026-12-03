---
"@rei-standard/amsg-shared": patch
"@rei-standard/amsg-server": patch
"@rei-standard/amsg-client": patch
---

大值读写的 CPU 降到原来的约十分之一

`bytesToHex` / `hexToBytes` / `bytesToBase64` 改成查表实现，输出与报错和之前逐字节相同，存储密文和请求信封格式不变，新旧版本互读互写。本机 Node 24 上一条 5 MiB 的值：`PUT /client-state` 从约 630 ms 降到约 40 ms，`GET /client-state` 从约 380 ms 降到约 40 ms，hook 的 `readState` 读回从约 210 ms 降到约 20 ms；客户端加密请求体从约 24 ms 降到约 10 ms。server 的提速来自 shared，装上新版 shared 即生效。
