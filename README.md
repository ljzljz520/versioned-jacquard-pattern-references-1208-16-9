# 读纹窗口 (Read-Pattern Window)

在布面（"花带"）上流式展开引用花片，点开任意花心即可反查它引用的版次花片。

## 它解决什么

- **同名新旧版花片**：同一花名声明多个版次，引用记录精确到 `(nameId, version)`。
- **倒序 / 迟到声明**：引用通常先于声明到达。每个引用进入以待补键 `nameId:version`
  为索引的空位；声明到达时只回填键完全匹配的空位，迟到的 v2 声明绝不会误填引用 v1 的空位。
- **嵌套花片边界**：每个 OPEN 记录携带相对父 OPEN 帧末尾的字节偏移，解析器按绝对字节
  位置交叉校验；即使发生字节级损坏，OPEN/CLOSE 的栈式括号仍是可点击结构，父帧被删的
  子树不致消失。
- **流式压测一致性**：任意切分（1 字节、7 字节、整带）喂入，事件流与整带连续跑完逐字节吻合；
  任意前缀上点开的花心，与对该前缀做一次独立整带重放得到的视图完全一致。

## 目录

```
src/format.js      帧格式常量与编码
src/crc32.js       CRC-32
src/sha256.js      增量 SHA-256（读带与重放校验共用）
src/parser.js      增量流式解析器（定长携带窗口 + 字节级重同步）
src/huabook.js     花书：引用回查、版次补位、嵌套校验（列式存储）
src/session.js     读纹窗口会话（点击查询 API）
tools/gen-corpus.js  60 条可重放花带生成器（确定性）
tools/bandcheck.js   离线校验：整带 vs 前缀流、逐帧边界
tools/reference.js   整缓冲参考解码器（差分测试 oracle）
tools/gen-scale.js   大规模合成花带生成器
bench/stream-bench.js  单核吞吐 + RSS 预算闸门（60 带）
bench/scale-bench.js   字节量翻倍下的内存平坦性验证
test/*.js          语义、解析差分、重放差分、字节重同步、迟到声明、UI 端到端
public/            浏览器读纹窗口（同一引擎打包运行）
server/serve.js    静态服务
```

## 运行

```bash
node tools/gen-corpus.js corpus     # 生成 60 条花带与 manifest
node scripts/build-browser.js       # 打包浏览器 bundle
node scripts/run-all.js             # 全部不变量
node server/serve.js 8080           # 打开 http://localhost:8080/
```

性能闸门（单核）：

```bash
taskset -c 0 node --expose-gc bench/stream-bench.js corpus 65536 5
```

指标：60 带拼接流、单核，`bestMiBPerSec ≥ 2`、`worstGrowthMiB < 52`。
内存随当前花心/待补结构增长，与字节总量无关（见 `bench/scale-bench.js`：8/32/96 MiB
同结构带，净增长持平）。

## 字节格式

```
帧: 'F' 'R' | type u8 | payloadLen u32le | payload | crc32 u32le
crc32 覆盖 type、payloadLen 与 payload。

OPEN   实例 id u32 | 父 id u32(0xFFFFFFFF=根) | relOffset u32 | 花名 id u32 | 引用版次 u32
CLOSE  实例 id u32
DECL   花名 id u32 | 版次 u32 | nameLen u16 | name | metaLen u16 | meta
```

`relOffset` 是到父 OPEN 帧末尾的字节距离，作为嵌套边界的软校验；帧是否被接受只取决于
魔数、类型、长度界限与 CRC，因此字节删除只移动真实位置、不会令完好帧失效。解析器在任
何不匹配处逐字节重同步，重叠或嵌套在载荷里的魔数对也会被重新发现。
