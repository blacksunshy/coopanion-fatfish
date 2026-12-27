# 更新说明

## 0.6.37 — 未发布

- **人一开口就停止朗读**（issue [#25](https://github.com/blacksunshy/coopanion-fatfish/issues/25)）：`scan()` 收到人的语音事件（`desktop-pet.speech`）时先 `hush` 再转交 DSH，正在念的气泡立刻停下、排队的话也一并丢弃，不再继续灌进麦克风。打字发的消息不触发（只有开口说话才停）
- 局限说明：按住说话「按下即静音」需要本体在键按下时广播一个跨扩展信号，当前没有这条通道（`listen` 各阶段只发给桌宠页面，`voiceFrame` 也只走页面 socket），所以本版只能做到「第一句识别落地时立刻停声」；完整方案要本体在 `setTalking` 时落一个不投递给模型的事件
- 测试：`tsc --noEmit` 通过；`vitest` 126 passed（新增「语音事件触发 hush、打字消息不触发」回归测试）

## 0.6.36 — 已发布（npm）

- **修复「新建会话后第一句仍落到旧会话」**（issue [#24](https://github.com/blacksunshy/coopanion-fatfish/issues/24)）：`dsh_new_session` 以前成功后直接清掉 pin 并承诺「之后的话都会送到那里」，但 Host 的 `new` 并不会把 owner 移到新会话，于是下一条不带 `session` 的 `say` 仍落回此前 pinned 的旧会话。现在成功后先 `pinnedSession = 新 id` 再 `await client.pick(新 id)`，Host 确认切换后才承诺落点；切换被拒则如实回「已建好但没能设为说话目标……请用 dsh_pick_session」
- **审批通知带会话标识**（配合 connector 0.2.32 / issue [#23](https://github.com/blacksunshy/coopanion-connector-dsh/issues/23)）：`approval` 帧新增可选 `session`，通知文案追加「（会话 xxxxxxxx）」，多个会话同时等审批时能分清是哪一条在等
- 无破坏性协议改动：旧 connector 不带 `session` 时文案不变；兼容 connector 任意 0.2.x（建议 ≥0.2.32，才有「非 owner 会话的审批也转发」与「运行中插话」）
- 测试：`tsc --noEmit` 通过；`vitest` 125 passed（新增「新建会话后下一句带新 session」「切换被拒时如实回报」两条回归测试）

## 0.6.35 — 已发布（npm）

- **端口发现能识别 401，并给出可执行的提示**（配合 connector issue [#21](https://github.com/blacksunshy/coopanion-connector-dsh/issues/21)）：DSH 0.3.0 起 Host 默认要求鉴权，若是**旧版 connector + 新版 DSH**，`GET /coopanion/status` 会返回 401，而旧逻辑把它当成"这里不是桥"直接跳过，用户只看到"找不到 DSH"却不知道原因。现在 `discoverBridge()` 遇到 401/403 会通过 `onAuthRequired` 回调把端口报出来，World 打一行 `DSH bridge on 127.0.0.1:<port> answered 401/403; update coopanion-connector-dsh to 0.2.29+`，一眼就知道该升级 connector
- 升级 connector 到 **0.2.29**（把 Host 本机路由显式声明 `anonymous`）后，发现与连接都恢复正常；这条只是为了在"还没升级 connector"时把原因说清楚，不改协议
- 无协议改动，兼容 connector 任意 0.2.x
- 测试：`tsc --noEmit` 通过；`vitest` 123 passed（新增「401 端口会被 onAuthRequired 报出」回归测试）

## 0.6.34 — 已发布（npm）

- **修复「肥鱼说完最后几个字被截断」**（discussion [#19](https://github.com/Pal-AI-Lab/cortico-extensions/discussions/19)）：句子流水线（sentencePipelineEnabled）开启时，当前句在播放的同时下一句已经在合成；而 Edge 合成 toFile() 永远写到同一个「音频目录/audio.mp3」，于是下一句的合成会覆盖正在播放的当前句文件——当前句尾部被截断或替换成下一句开头，表现就是「最后几个字几乎必然没了」。现在每段 Edge 语音各自用 mkdtemp 建一个独立子目录（clip-XXXX/audio.mp3），prepare 与 play 再也不共用文件；播放/丢弃时会连同该子目录一起清理
- 顺带修好一个相关竞态：合成 45 秒超时被丢弃时，旧代码按路径 rm 回收，可能误删紧接着新一句正在写的同名文件；独立目录后只回收自己那一段
- 无协议改动，兼容 connector 任意 0.2.x
- 测试：tsc --noEmit 通过；vitest 122 passed（新增「两段同时 prepare 得到不同文件」回归测试）

## 0.6.33 — 已发布（npm）

- **可禁用自动新建 DSH 会话**：设置里新增「自动新建 DSH 会话」开关（默认开），关掉后 fatfish 永远钉在当前 DSH 会话，上下文满了或 400 回合都不会 handover。适合想让 DSH 在一个会话里一直跑到底的人。内部实现是 maybeHandover() 开头加 if (!autoHandover) return;，其它逻辑原封不动，开着时保持老行为
- **修掉一条遗留的调试日志**：0.6.31 临时加的 host.log.info(fatfish onFrame ...) 忘了删，它会让每个 DSH 帧都多打一行没用的 textLen/textHead
- 顺手把 config.ts 的 ttsEnabled 默认值从 git restore 恢复的 true 改回 0.6.30 设定的 false
- 无协议改动，兼容 connector 任意 0.2.x
- 测试：tsc --noEmit 通过；vitest 121 passed（新增 "autoHandover 关了就算 480 回合也不 handover"）
## 0.6.32 — 已发布（GitHub Release）

- **每条 DSH 会话只交接一次（issue [#20](https://github.com/blacksunshy/coopanion-fatfish/issues/20)）**：之前只有一个布尔位 `handoverStarted` 做守卫——交接成功后它会被 `sendHandoverSeed()` 结尾清掉（为了让新会话以后可以交接）。但 Host 的 auto-follow 可能把 session 又拉回老会话，此时老会话 id 上一回合刚 handover 过、turn 数还 ≥ 400、守卫又被清了——下一回合结束再次 handover，于是每回合新建一个 DSH 会话。现在加了一个 `Set<string>` 存"已交接过的 session id"，每次 `maybeHandover()` 开头先查本 session 是否在集合里，在就直接 return；只有 `newSession()` 成功时才把**离开的** session id 加进去。这样即使被 auto-follow 拉回去，也不会对同一条老会话二次交接
- 无协议改动，兼容 connector 任意 0.2.x
- 测试：`tsc --noEmit` 通过；`vitest` **120 passed**（新增回归测试：session-A 在 turn 480 时 handover → 模拟 auto-follow 拉回 + handoverStarted 重置 → turn 481 不再新建会话）

## 0.6.31 — 已发布（GitHub Release）

- **DSH 批准 / 提问的 notice 不再让 bot 假装自己能代点**：默认关闭「替人物点 DSH 选项与批准」（`answerForMe=false`）时，connector 那边根本不会发 `request` frame，只发普通的 `approval` / `question` notice——此时 bot 只能告诉人物「DSH 正在等你批准 xxx」，让他切到 DSH 窗口自己点。但旧的 `requestNotice()` 里始终写着"用 dsh_approve 替他点"、"先用 pet_ask 把选项放进气泡"——bot 照做了，工具却不存在或 desktop-pet 气泡点击结果回不来，于是用户看到 Coo 在那晃、说些让人以为"代点成功"的话，DSH 那边还是得手动点，任务跑完甚至可能误以为批准已经过了又继续激活一轮。现在 requestNotice 会根据 `answerForMe` 开关条件化文案：关着就直说"这是让人物自己去 DSH 窗口点的提示，不要代点"；开着才说"人物表态后用 dsh_approve / dsh_answer 提交"，并保留 issue #18 的 pet_ask 指引（单题 1–3 选项时让 bot 把选项放进气泡，人物点完 desktop-pet 会把选中的 label 作为事件回送，bot 再调 dsh_answer）
- **ENV_PROMPT 新增一节专门讲 approval / question notice 的处理规则**：明确告诉模型这些点只有人物自己能在 DSH 窗口里点到，开关没开时不要假装能帮；开了之后也得等人物表态才调工具，不能自己选
- 无协议改动，兼容 connector 任意 0.2.x
- 测试：`tsc --noEmit` 通过；`vitest` **119 passed**（issue #18 的 pet_ask 指引回归测试也跟着保留）

## 0.6.30 — 已发布（GitHub Release）

- **朗读默认关闭，不再没被要求就多出一路声音**：此前装完本包，`ttsEnabled` 默认是开——桌宠一句话还没说完，软件自己的「念出气泡文字」（逐字音节）和本包的整句 TTS 一起响，听感就是「带回音」；而关掉软件那个开关又停不下本包的朗读，于是有人以为「关不掉」。现在 `ttsEnabled` 默认 `false`，新装和没动过这项的配置都不再出声；想要整句朗读的人显式打开「朗读桌宠的话」即可，已有配置里写着 `true` 的保持原样
- **设置项与文档写明两个开关的关系**：设置项提示改为「本扩展自己的整句朗读，和软件设置里的『念出气泡文字』是两个独立开关，两个都开会叠音」；README 的 `ttsEnabled` 一行与功能简介同步更新，并注明想用整句朗读就把软件那个关掉
- **关闭时连朗读队列都不再进**：扫描到气泡台词时先看开关，关着就直接跳过，不占队列、不写字面日志，灯保持 idle
- 无协议改动，与 `coopanion-connector-dsh` 任意 0.2.x 版本兼容
- 测试：`tsc --noEmit` 通过；`vitest` **119 passed**（新增「默认配置下气泡不出声」）

## 0.6.29 — 已发布（GitHub Release）

- **修「说着说着就卡死、一直转圈圈、什么话也不说」**（discussion [#19](https://github.com/Pal-AI-Lab/cortico-extensions/discussions/19) 的最新反馈）：语音合成这一步没有任何上限。Edge 的 WebSocket 在网络被 VPN 换路由、笔记本休眠回来之后，可能**既不回包也不关闭**，`toFile()` 就永远挂着——这一句永远不结束，后面的每一句都排在同一个链条后面，`speaking` 灯也一直转；人还在说话、话照常转给 DSH，大肥鱼却不再出声，看起来就是「卡死」。现在：
  - 合成有 45 秒上限（高于 http 引擎自身的超时 + 一次 Edge 重试），超时即丢弃这一句并断开旧 socket，下一句重新连接；被放弃的调用如果之后才返回，它的临时文件也会被删掉
  - 播放有 5 分钟上限，播放器僵住时强制结束并放开链条
  - 超时丢弃**不进失败冷却**，下一句立刻重试，恢复不需要重启
- 测试：`tsc --noEmit` 通过；`vitest` **118 passed**（新增「合成永不返回时按期限放弃」）

## 0.6.28 — 已发布（GitHub Release）

- **重连不再白等一次全端口扫描**（issue [#19](https://github.com/blacksunshy/coopanion-fatfish/issues/19)）：断线时旧代码在「是否允许扫描」的节流判断之前就把 `discoveredUrl` 清掉了，于是每次重试都去拨配置里的 URL，而能把同一个端口重新找回来的扫描又被 20 秒冷却挡着——端口根本没变，重连却要等完冷却（约 4–5 秒）。现在最后找到的地址会一直用到扫描真的落空才丢弃；扫描确认 DSH 就在配置端口时，也顺手清掉过期的旧地址
- **上下文占用超过窗口时不再误判为「快满了」**（issue [#17](https://github.com/blacksunshy/coopanion-fatfish/issues/17)）：代理模型会在上游折叠历史，Host 若用 `tokenMeter.measure()` 读原始 transcript，就会报出比窗口还大的数字（实测 1.36M / 1M 窗口，实际只用了 12.5%），大肥鱼据此把刚开的会话交接掉了。现在 `used > size` 或缺少其中一个数都视为「读不出可信占用」，退回 400 轮兜底
- **1–3 个选项的问题会先用 `pet_ask` 放进气泡给人物点**（issue [#18](https://github.com/blacksunshy/coopanion-fatfish/issues/18)）：此前题目与选项只进了模型上下文，气泡上没有能点的按钮；现在单个问题且选项 ≤ 3 时，通知里会让模型先调 `pet_ask` 把选项摆出来，人物点完或直接说话后再用 `dsh_answer` 提交。没有 `pet_ask`（未装桌面宠物包）时按原样把问题交给人物
- 与 Host 侧配对：`coopanion-connector-dsh ≥ 0.2.28`（占用数字改为读 `contextPressure`）；旧 Host 也能用，只是拿到不可信数字时按轮次兜底
- 测试：`tsc --noEmit` 通过；`vitest` **117 passed**（新增重连保留地址、不可信占用不回退、缺数字退回轮次、1–3 选项提示与 4 选项不提示）

## 0.6.27 — 已发布（GitHub Release）

- **扩展简介重写**：市场里只留「能做什么」与「安装需要什么」，不再把每一版的改动堆在简介里（原先中英文各七千多字节）；逐版改动统一看本文件
- 无功能改动，行为与 0.6.26 完全一致

## 0.6.26 — 已发布（GitHub Release）

- **新增「替人物点 DSH 的选项与批准」（讨论 [#19](https://github.com/Pal-AI-Lab/cortico-extensions/discussions/19) 里 qwq-awa-qnq 的建议，需 connector-dsh ≥ 0.2.25）**：设置里打开 `answerForMe`（默认关）后，大肥鱼连上 DSH 时在 `hello` 里声明 `caps: ['answers']`；DSH 弹出批准或 `ask_user_question` 时请求直接发过来，它用两个新工具回决定——`dsh_approve`（`allowed-once` / `rejected` / `cancelled`）与 `dsh_answer`（按选项 label 选择，支持多选与自定义文本），你不在键鼠前也能让它代点
- **只点你自己的会话**：Host 只在桌宠拥有的那个会话里接管，别处的提问照旧交还桌面；请求带编号与工具名进通知，5 分钟没处理由 Host 自动过期交还，断线时本地待决请求一起清空
- **默认关闭、旧组合不受影响**：开关关着就不声明能力、也不暴露这两个工具，Host 继续按原来的批准 / 问句通知路径工作；`notify` 各档位行为不变
- 与 Host 侧配对：`coopanion-connector-dsh ≥ 0.2.25`（`request` / `request-end` / `answer` 帧）
- 本版同时发布 main 上累积的 0.6.22 ~ 0.6.25（`dsh_sessions` 清单、指名投递、固定与落点分开、会话标题、运行状态）
- 测试：`tsc --noEmit` 通过，`vitest` 全绿（新增请求帧解析、`dsh_approve` / `dsh_answer` 的 label 往返与单选/多选/未知选项拒绝、请求过期与开关关闭四条路径）

## 0.6.25 — 已发布（GitHub Release）

- **新增：`dsh_sessions` 每行带「正在跑 / 空闲」**（半星star 追加的需求）。此前清单能告诉桌宠「有哪些会话、叫什么」，但说不出「那边现在是不是还在干活」——于是同一件事被重复发一遍，或者把「还在想」当成「没回答」。现在：
  - Host 报 `running: true` 的行带「（正在跑）」：那边的沉默是「还在干活」，不是「没回答你」，别因为没立刻收到回复就重发同一件事
  - 报 `running: false` 的行带「（空闲）」：现在交过去会被重新拾起
  - Host 是 0.2.22 或更旧、根本不报这个字段时，两样都**不显示**——「报不出状态」不等于「空闲」，替它下结论等于让桌宠在一个没人检查过的会话上做决定
  - `en` 文案为 `(running now)` / `(idle)`
- **配套**：`coopanion-connector-dsh` ≥ 0.2.23 才会送 `running`；它取 DSH 自己的 `agent.status`，读不到时退回 `turn/start`／`turn/end` 的跟读
- 测试：`tsc --noEmit` 通过；`vitest` **108 passed**（新增「正在跑／空闲分别标出」「Host 报不出状态时两样都不显示」）；`describe.json` 由 `scripts/emit-describe.mjs` 重新生成；`dist/webui.js` 已重建

## 0.6.24 — 已发布（GitHub Release）

- **新增：`dsh_sessions` 每行带会话标题**（半星star 提的需求：让 DSH 的每个会话都能被桌宠感知，给标题就够它自己认路）。此前每行只有 `id` + 工作目录，桌宠分不出「修桌宠发错会话的」和「整理鱼语料的那份」，只能猜；猜就是发错的起点。现在：
  - 行格式由 `- {id}  {cwd}` 变为 `- {标题}  {id}  {cwd}`，标题在前——它是唯一说明"这个会话在聊什么"的字段
  - 没起名的会话（人物还没在里面说过话）显示「（还没起名）」，与"Host 太旧、根本不送标题"区分开的是同一个兜底文案，两种情况下 id 与目录都还在
  - 面板的会话选择器同样优先显示标题，拿不到时退回短 id + 目录名
  - `en` 文案为 `(untitled)`
- **配套**：`coopanion-connector-dsh` ≥ 0.2.22 才会送 `title`；更旧的 Host 不送这段，清单退回原样，行为不变
- 测试：`tsc --noEmit` 通过；`vitest` **106 passed**（新增「按标题列出开会话」「没标题时说明」两条，「两个标记分开」的三条改为带标题断言）；`describe.json` 由 `scripts/emit-describe.mjs` 重新生成；`dist/webui.js` 已重建

## 0.6.23 — 未发布

- **修复：`dsh_sessions` 把 Host 的落点当成自己的目标**（0.6.22 装机实测发现）。0.6.22 让桌宠看见了会话清单，但每一行只标一个「默认送到这里」——那是 **Host 的 owner**，不是桌宠自己固定到哪。于是人在别的会话说过话之后，桌宠读清单会把 Host 的落点当成「我要发的地方」，接着要么对着错的会话发，要么误以为自己的固定丢了
  - 现在两个标记分开：**「（你就指着这里）」**只出现在桌宠自己 `dsh_pick_session` 固定过的那一行，**「（默认送到这里）」**只出现在 Host 报 `owner` 的那一行，两者不一致时按前者为准
  - `dsh_sessions` 的工具描述与 `definition.ts`（即扩展自述 `describe.json`）都写明了这一点，`ENV_PROMPT.md` 里的「先看清会话，再说话」同步更新
  - **修正上一版的遗漏**（装机双标记实测发现）：两个标记此前是互斥的 `else if`，而 `dsh_pick_session` 之后 Host 对**同一行**同时报 `owner` 与 `pinned`——于是「（默认送到这里）」被「（你就指着这里）」挤掉，清单里一行落点都没有，读起来像「不加固定的话哪儿都不去」。现在宿主报 owner 的那一行**始终**带「（默认送到这里）」，同一行可以同时是「你就指着这里」「默认送到这里」「已固定」。面板的会话选择器用同一条规则
- **配套**：`coopanion-connector-dsh` ≥ 0.2.21 起，模型自己的输出（`assistant/message`、工具调用、回合起止）不再抢走 Host 的归属——两侧一起升，固定过的会话才不会再被悄悄换掉
- 测试：`tsc --noEmit` 通过；`vitest` **105 passed**（新增「自己的目标与 Host 的落点分开标出，且互不冒充」「固定到 Host 已经在用的那个会话时，同一行同时带两个标记」）

## 0.6.22 — 未发布

- **修复：话发错会话**（讨论 [#19](https://github.com/Pal-AI-Lab/cortico-extensions/discussions/19) 的另一半）。根本原因是 DSH 侧插件只有一个「猜出来的默认会话」：它取最新注册的非子代理 agent，而 DSH 在人物**只切标签页不说话**时一条事件都不发——于是桌宠说出的每一句话都可能落进几小时前那个 tab。本版让桌宠自己核对，而不是继续信那个猜测：
  - **新增 `dsh_sessions`**：列出此刻开着的全部会话（子代理不列），标出「默认送到这里」是哪一个、哪个被固定；清单为空时直接回「先新建一个再说话」
  - **`dsh_send` 指名投递**：固定过（`dsh_pick_session` / 面板「固定到当前会话」）之后，帧里带 `session`，Host 先按当前清单复核再投递；会话被归档/关闭就拒回，**绝不静默换成别的会话**
  - **收据带落点**：`accepted` 带 `session`，`dsh_send` 回「已交给 DSH（会话 …）」而不是笼统的「已交给 DSH」；被拒回时把 `code` 与原因原样交给 Coo，它照着清单重新对准，不再盲目重发
  - **拒绝即恢复**：`refused` 携带的会话清单会留在手里，下一次 `dsh_sessions` 不必再问一轮
  - **`dsh_pick_session` 记住本地固定**：切换成功后本地也记下，下一句话就会指认这个会话，而不是重新落回 Host 的猜测
  - **交接种子指名投递**：上下文将满自动交接时，种子句显式发给新会话，不再和 Host 的 owner 抢
- **环境提示词**（`ENV_PROMPT.md`）新增一节「先看清会话，再说话」：不确定就 `dsh_sessions` → `dsh_pick_session` → `dsh_send`，并明确写下**「该不该新建会话」的判断依据是清单为空或要的会话已不在清单里**
- 兼容：`PROTOCOL_VERSION` 仍是 1，新增字段一律可选。旧 Host（< 0.2.20）不认识 `say.session`，会忽略它并按老规矩投递，本版会如实报「收据没有说明落在哪个会话」；旧桌宠连新 Host 行为完全不变
- 需要 `coopanion-connector-dsh` **≥ 0.2.20** 才用得上指名投递与清单推送
- 顺带：新增 `scripts/emit-describe.mjs`，用 esbuild 打包真实的 `definition.ts` 重新生成 `describe.json`（此前只能手改 JSON，容易和 `tools()` 漂移）
- 测试：`tsc --noEmit` 通过，`vitest` 99 passed（新增 6 条：指名投递、拒回原因与清单、`dsh_sessions` 列出并标出默认、空清单、面板/工具对齐）→ 0.6.23 又加 1 条后为 104 passed

## 0.6.21 — 已发布（GitHub Release）

- **修复：在 DSH 里手动切会话会被大肥鱼抢回去**（讨论 [#19](https://github.com/Pal-AI-Lab/cortico-extensions/discussions/19)，YuYinDaJiang 报告）：大肥鱼身上钉着会话时，它每次收到 Host 的 `ready` 都会把本地固定重新 `pick` 一次。而 connector ≥ 0.2.5 的自动跟随会在你于另一个会话说话时把归属切过去并发 `ready` —— 于是大肥鱼立刻把归属抢回旧会话，你怎么切都「还在旧对话上」。现在：**连续在线时以 Host 的归属为准，跟随你切到的会话并丢掉本地固定**；只有断线重连后的第一个 `ready` 才恢复自己的固定（那种情况是 DSH 重启丢了 pin）
- **修复：新建会话/列会话一律报「超时」没有原因**
  - connector 侧（需 ≥ 0.2.19）给新建接口加 8 秒上限，失败带原因
  - 桌宠侧把 Host 的 `error` 帧当作对应请求的回答立即返回，并在日志里记下 Host 的原话（例如「this Host does not support listing sessions」），不再白等满超时
- **顺带修正**：自动交接的种子句判断此前用了刚被赋值的 `this.session`，永远为真；现在与上一状态比较，你手动切走时会正确放弃这次交接并重新上膛
- 测试：`tsc --noEmit` 通过，`vitest` 97 passed（新增「Host 用 error 帧回答列会话时立即返回而非等满超时」）

## 0.6.20 — 已发布（GitHub Release）

- **纯描述修复版，代码与 0.6.19 完全一致**：0.6.19 发布时漏更新了 package.json 的 `cortico.locales` 双语描述与 README（扩展市场「介绍」的数据源），市场详情页看不到 0.6.19 的两个新功能——上下文将满自动交接（需 connector-dsh ≥ 0.2.18）与「只当嘴」模式。本版补齐这两处描述
- 发布脚本 `release.mjs` 新增硬断言：`cortico.locales.zh/en.description` 必须包含当前版本号，否则发布在阶段 0 直接失败——不再依赖记忆防漏

## 0.6.19 — 已发布（GitHub Release）

- **上下文接近满时自动交接会话（PR [#15](https://github.com/blacksunshy/coopanion-fatfish/pull/15)，致谢 @yuwanyou）**：DSH 在 `turn-end` 报上下文用量（需 `coopanion-connector-dsh` ≥ 0.2.18）时，桌宠在用量到 90% 自动新建会话、钉住、切过去，并投递一句交接种子；DSH 不报用量时回退到 400 轮兜底。每个会话最多交接一次，新会话绑定（`ready`）后立即发种子，不再等兜底计时器
- **「只当嘴」模式**：另一个 world 注入 `globalThis.__cooPetSayRaw(text): boolean` 后，批准 / 回答 / 出错 / 回复直接进气泡、不叫醒桌面 AI；回合标记与工具调用保持静默。需要批准/回答时仍会推气泡，人不在线也看得到
- 修复：原 PR 把 `ready` 处理放进了 `onFrame`，但 `ready` 只走 `onState` 从不进 `onFrame`，导致种子永远要等 4 秒兜底、手动切会话也不会重新上膛——已移到 `onState`；另修正了 `newSession` / `say` 的返回形状与当前 `client.ts` 不符（`{ok:true}` / `{ok:false}`、`string|null`）的编译错误；以及「只当嘴」模式下 `turn-end` 被提前 return 导致交接永不触发的问题

## 0.6.18 — 已发布（GitHub Release）

- **DSH 通知新增 `decisions` 档（默认仍 `results`）**：只穿透 `approval` / `question` / `error` 三类需要人拍板或出错的帧；`turn-start` / `turn-end` / 回复（连同工具调用）**不推、不缓存、不排队**，直接丢弃，普通回合不会叫醒桌宠。`askRemind` 仍独立于档位（它只念白、不叫醒）——两者同时打开时，`question` 由提醒接管，不再额外推一条文字通知，与 `results` 档一致。不写这个新值时行为与 0.6.17 完全一致
- 非法或缺失的 `notify` 值照旧回落 `results`；从 `results` 热切到 `decisions` 时会清掉尚未发出的回合缓存，兜底计时器不会在切换后补推一条
- 测试：新增 3 条用例（`decisions` 只放行批准/回答/出错、且不留下回合缓存；`askRemind` 与 `decisions` 互不影响；从 `results` 热切到 `decisions` 且无新帧时，兜底计时器不补推）

## 0.6.17 — 已发布（GitHub Release）

- **选择框提醒（`askRemind`，默认关）**：DSH 弹选择框（`ask_user_question`）时，桌宠直接念一句固定的「请选择」，0/10/60/120 秒各一次，用户选中/跳过/超时立即停；**不叫醒桌面 AI**——省 token，也避免和「DSH 通知」的提醒叠成两句。下一个回合开始（`turn-start` / `turn-end`）也会清掉剩余提醒，不会在已经继续干活之后还在催
- 开关在「DSH 桥接」组里，可随时关；关闭时行为与旧版完全一致。按住说话键（hush）或关掉朗读时，提醒同样不发声
- 配套：`coopanion-connector-dsh` ≥ 0.2.17（新增 `question` / `question-end` 帧）。旧 Host 不发帧时该开关无副作用；本扩展也忽略它不认识的帧
- 测试：新增 4 条 `askRemind` 用例（提醒计时器建立 / 收到答案清除 / 下一回合清除 / 关闭时只发通知），`tsc --noEmit` 通过，`vitest` 93 passed

## 0.6.16 — 朗读引擎可插拔（edge / http）+ 可选分句流水线（致谢 @ink1453）

合入社区 PR [#11](https://github.com/blacksunshy/coopanion-fatfish/pull/11)（对应 issue [#10](https://github.com/blacksunshy/coopanion-fatfish/issues/10) 的建议 1 与建议 3）。两项都是 opt-in：**不写新键时，行为与 0.6.15 完全一致**。

### 1) 可插拔朗读引擎

- 新增 `engine`：`edge`（默认，内置微软 Edge TTS）或 `http`（你自己的语音服务）
- `http` 引擎按最小契约工作：`POST {input, voice, speed}` 到 `httpUrl`，返回 `audio/wav` 或 `audio/mpeg`；音频落临时文件后仍走原来的播放链路（Windows MCI / macOS afplay），打断与 `tts_hush` 全部不变
- `fallbackEdge`（默认开）：HTTP 服务失败或超时**静默回退 Edge**，宠物不会失声；关掉则跳过该句
- `timeoutMs`（默认 20000）是单次请求上限；`speed`（默认 1，范围 0.25–4）随请求体发出
- Windows 播放入口改为按文件扩展名选设备（`.wav` → `waveaudio`，`.mp3` → `mpegvideo`），HTTP 返回 wav 也能直接播
- 桥接半边零改动，无新依赖（用 Node ≥22 自带的 fetch）

### 2) 分句流水线（opt-in，默认关）

- `sentencePipelineEnabled`（默认 `false`）打开后：不超过 `sentencePipelineMaxChars`（默认 40）的气泡按中英句末标点切开，播第 k 句的同时预合成第 k+1 句，句间空隙只剩剩余合成时间
- 超过阈值的长句仍整段一次合成：首声慢一些，但绝对没有句缝
- `tts_hush` 兼容：预合成但还没播的片段会被丢弃，不会在打断之后补念
- 过短的片段（少于 6 字）会并入下一句，不会单独成片段

### 配置文件写坏也不会失声

非法 `engine` 当 `edge` 处理，数值越界会被钳制，缺省的键全部回落到安全默认值。

关于「说话键取消朗读」和「跨扩展一次只一个声音」：这两项的事件源与约定在 desktop-pet core，本包只消费事件，已在主仓提 issue 跟踪（[Pal-AI-Lab/Coopanion#556](https://github.com/Pal-AI-Lab/Coopanion/issues/556)），不在本版范围。

## 0.6.15 — 启动不再无条件全端口扫描；自动发现可关闭（VPN 兼容）

市场评论里 @Barlthor 报告：使用本扩展会与 VPN（0cloud）冲突，表现为 VPN 内核反复断开。

- **根因（最可能）**：本扩展启动时**无条件**对整个动态端口范围做一轮 TCP 扫描找 DSH（最多 6 万+ 个连接、约 2 秒、并发 64），连不上 DSH 时还会每 3~30 秒重扫。VPN 客户端若用 TUN / LSP / WFP 之类方式钩住回环或全局流量，这批连接会全部穿过它的内核——0cloud 的内核被打到反复重启，重启期间 DSH 还是连不上，桌宠再扫，形成循环
- **修复 1：缓存优先，不再每次启动都扫**。上次连上的端口本来就记在 `fatfish-bridge.json`（7 天内有效），但旧版启动时照样强制全扫；现在启动先拨缓存端口，拨不上（毫秒级失败）才开始扫描——缓存有效时整轮扫描完全不发生
- **修复 2：自动发现做成配置项 `discover`（默认开）**。被 VPN/安全软件误报的用户可以关掉它，改为在「地址」里手填固定端口——配合把 DSH 的 `webserver.port` 在 profile 里钉住（见 DSH 侧 README），彻底没有任何扫描行为
- 新增回归测试：缓存新鲜时启动不扫（哨兵端口 2.6 秒内零连接）、无缓存时启动照常扫
- 语音（Edge TTS）不受影响：它只做出站公网连接，不会反向影响 VPN

本地没有 0cloud 环境，无法直接复现该冲突；升级后若仍复现，请带上插件版本、VPN 的代理模式（TUN/系统代理/虚拟网卡）与断开时机反馈。

## 0.6.14 — 端口发现修盲区、面板显示真实地址、新建会话可指定工作区（致谢 @allisera）

合入社区三个 PR（[#6](https://github.com/blacksunshy/coopanion-fatfish/pull/6) / [#7](https://github.com/blacksunshy/coopanion-fatfish/pull/7) / [#8](https://github.com/blacksunshy/coopanion-fatfish/pull/8)）与 DSH 侧 issue [#9](https://github.com/blacksunshy/coopanion-fatfish/issues/9) 的配套修复：

- **端口发现不再漏扫低段动态端口（PR #6）**：原扫描写死 49152–65535，但有些机器 `netsh int ipv4 show dynamicport tcp` 的范围从 1024 开始（实测 DSH 落在 13141，旧扫描永远找不到）。现在 Windows 上运行时读 netsh 的实际范围（按数字解析，不受系统语言影响），读不到回退 1024–65535，结果缓存一次
- **面板与 `fatfish-bridge.json` 显示实际拨号的地址（PR #7）**：`start()` 拨号后同步 `rediscover(true)` 会清掉发现缓存，面板曾因此显示配置端口（19387）而非真正连上的端口（13141）。现在在拨号瞬间记下目标，连上后记录的就是真实地址
- **新建会话可指定工作区 + 新工具 `dsh_workspaces`（PR #8，需 connector ≥ 0.2.14）**：`dsh_new_session` 增加可选 `workspace` 参数（id 或路径），Host 回执带实际落点——旧 Host 静默忽略时如实报「无法确认落在指定工作区」而不是假装成功；`dsh_workspaces` 列出 DSH 各项目的 id / 路径 / 打开的会话数。connector 0.2.14 起 Host 侧匹配不上指定工作区会直接拒回并列出可用路径，绝不静默落到别处
- **DSH 侧 issue #9 的根因在 connector，已随 0.2.14 修复**：cordis 里未 inject 的服务属性是会抛错的访问器，`apply()` 开头的探测把插件整个炸掉、路由全灭；建议两边一起升

## 0.6.13 — DSH 通知默认只报结果，不再逐条唤醒（致谢 @minekooooo）

- **新增 `notify` 三档**：
  - `results`（默认）：每轮结束合并成一条通知，内容含 DSH 的回复与本轮工具调用次数；等待批准、等待回答、出错仍然立即推送
  - `all`：旧行为，每个事件一条（`turn-start`、每次工具调用、每条回复、`turn-end`）
  - `off`：只发送不接收——桌宠仍能向 DSH 说话，DSH 不再唤醒桌宠
- **根因**：connector 对 `turn-start`、每次 `tool/call`、每条 `assistant/message`、`turn-end` 逐帧发帧，桌宠对每一帧推一条 notice 且 `trigger: 'flush'`（立即唤醒 Co）——每条通知 = 一次模型调用。有人实测 DSH 干活 100 秒被唤醒 26 次，绝大多数是工具调用的过程噪音
- results 档下 5 秒兜底：这一轮迟迟收不到 `turn-end` 时，把已有回复单独报出来，不会因为结束帧丢失而一直沉默
- 合并只发生在桌宠侧，connector 不需要升级，旧版 Host 一样生效
- 想看每一步细节时把 `notify` 切回 `all` 即可，不用降级

## 0.6.12 — 没有会话时新建一个（PR #5，致谢 @ink1453；配合 connector 0.2.12）

- **面板新增「新建会话」按钮，Coo 新增 `dsh_new_session` 工具**：所有会话都被归档后，DSH 侧没有打开的会话，`dsh_send` 会被拒回；现在可以在 DSH 侧开一个新会话，建好即是 owner，桌宠自动接过去（协议新增 `new` / `created` 一对帧）
- 需要 DSH 侧 `coopanion-connector-dsh` **≥ 0.2.12**；旧版 Host 不认识 `new` 帧，会连上但一直等不到会话
- 新建成功会清掉「固定到当前会话」的 pin：你刚换掉的会话不该再把桌宠拉回去
- connector 0.2.12 起 `dsh_send` 的拒回文案在无会话时改为指向 `dsh_new_session`，Coo 能自己补齐这一步
- 本版合入社区 PR [#5](https://github.com/blacksunshy/coopanion-fatfish/pull/5)，commit 保留原作者署名

## 0.6.11 — 会话选择器 + 「解除固定」真正下发（配合 connector 0.2.11）

### 新增「选择会话」

- 桥接面板多一颗「选择会话」按钮：列出 DSH 全部实时会话（会话 id、模型、哪个是默认、哪个是固定的、子代理会话不列出），点一行就把桌宠切过去，不用再猜 id
- 固定状态下分两行显示「已固定（不跟随）」和「跟随 DSH 活动」，谁锁定、谁在跟着活动走一眼看得出

### 修复

- **面板显示「DSH 没有打开的会话」，但 DSH 明明有**：桌宠的帧解析器此前把 connector 的 `session-list` 当成未知帧丢掉，于是每次读列表都干等 10 秒超时后返回空。已补上解析
- **点「解除固定」状态不刷新**：此前只清了桌宠本地的 `pinnedSession`，DSH 侧的固定（pin）还在，DSH 继续把消息送进"已经放开"的会话、面板也还标着已固定。现在先向 connector 下发 `unpin`，成功后才清本地状态；connector 不支持时会直接报错，不再假装成功
- **切 tab 之后「会话」这一行永不更新**：以前只在握手时写一次。现在每次状态轮询都向 connector 问一次真实 owner（2.5 秒超时，问不到就保留旧值）
- **快速来回切换后列表标记错乱、旧响应盖掉新状态**：列表改为每次重绘（当前 / 已固定 / 默认三个标记都重算），并用读序号丢弃迟到的轮询响应；「刷新测试」现在把状态和打开中的列表一起重读
- 读列表失败与"真的没有会话"分开提示：前者显示「读取会话列表失败：DSH 没有回应，稍后再试」，不再误导成 DSH 真的没有会话

### 关于「快速切 tab 后会话 id 卡住」

DSH 只在真有活动（`agent/created`、`session/event`）时才通知插件，**只切 tab、不说话时一条事件都没有**——`agent/created` 只在该 tab 首次打开时发一次，所以多切几次就对不上了；`.dsh` 的持久化里也没有"当前会话"这个字段，桌宠无从得知静默导航。想立刻对准：点「刷新测试」或「选择会话」手动选一个。已经固定（pin）的会话本来就不该跟着跑，这种情况下 id 不动是正确行为。

### 需要 DSH 侧配合

会话列表与解除固定需要 DSH Host 插件 `coopanion-connector-dsh` **≥ 0.2.11**（仅 GitHub 分发，未上 npm）。低于 0.2.11 的 connector 没有 `list-sessions` / `unpin` 帧，本版会退化成"读列表超时"和"解除固定只清本地"。

## 0.6.10 — relayPerson 回归默认关（opt-in）+ DSH connector 升级提醒

### 为什么又把 relayPerson 改回默认关

0.6.6 把 relayPerson（转发人物打字到 DSH）默认从 `true` 改成 `false`，本意是"诚实认识论"——桌宠是第二张嘴，不是静默输入通道，默认关避免两边互聊循环。但那次改默认值**没有在 UI 上给够提示**，导致用户升级后桥明明连着、打字却不自动转 DSH，必须手动开配置才恢复——**默认关等于升级后主路径功能消失**。

0.6.9 改回了 `true`（让主路径先能用）。但回归 opt-in 才是长期方向：**基础设施不替用户做"要不要转发"的决定**。

这次 0.6.10 把 relayPerson 再改回 `false`，但**三个关键变化**保证不再踩 0.6.6 的坑：

1. **所有面向用户的文案（README、package.json locales、扩展市场描述）最显眼位置明确写了怎么开、为什么开**
2. **明确写了为什么要升级 DSH connector 到 ≥ 0.2.10**——v0.2.10 修复 CSWSH 安全漏洞 + 自动转发默认开 + 持久化（关掉的开关重启不丢）
3. **config.ts 里 relayPerson 和 relayPet 对称**——两个都是默认关，用户按自己的场景 opt-in

### 关于 relayPet（保持默认关）

relayPet（转发桌宠台词到 DSH）从 0.6.5 起就默认关，这次不动。原因：桌宠台词 → DSH → 桌宠听到 DSH 回复 → 桌宠再说话，容易形成两嘴互聊循环。只有当你明确要"让桌宠说的每句话也变成 DSH 的 user/message"时才开它。

### 关于 DSH connector-dsh ≥ 0.2.10

这是**强升级要求**。低于 0.2.10 的 connector：
- v0.2.9 只修了 CSWSH（Origin 拒绝），但自动转发仍是默认关，没有持久化
- v0.2.8 之前没有 CSWSH 修复，也没有持久化
- **只有 ≥ 0.2.10** 同时满足：CSWSH 修复 + 自动转发默认开 + 持久化（关掉的开关写入 coopanion-forward.json）

> ⚠️ connector 是独立仓库（https://github.com/blacksunshy/coopanion-connector-dsh），仅 GitHub 分发，不上 npm。DSH desktop profile 里用 `pnpm add github:blacksunshy/coopanion-connector-dsh` 升级。

## 0.6.9 — 把 relayPerson 默认值改回 true

0.6.6 把「转发人物的话」(`relayPerson`) 默认从 `true` 改成 `false`，本意是安全默认值（诚实认识论）。但这是主路径功能——绝大多数用户升级后桥明明连着，打字却自动不转 DSH，要手动开配置才恢复。**默认关 = 升级等于功能消失**，不合适。

这次改回 `true`，`relayPet` 保持 `false`（桌宠自己的台词自动转发进 DSH 容易形成两嘴互聊的循环，仍默认关）。

如果你的产品场景就是默认不开自动转发，**升级后在配置里显式关掉 `relayPerson` 即可**，不要等默认值帮你做这个决定。

## 0.6.7 — 修复 npm description 被截断

npm registry 对 `description` 字段有 **255 字节硬上限**。0.6.6 的 package.json 写了 772 字符的中英双语完整 description，publish 时被强制截断到 255 字节，安全提醒的后半段全没了。这次把双语 description 压缩到 254 字节内，同时保留所有关键信息：默认关转发 + DSH 升 v0.2.9 修 CSWSH。

> 注意：255 字节是 UTF-8 字节不是字符数，中文 1 字 = 3 字节，英文 1 字母 = 1 字节。以后每次写 description 都要 `[Text.Encoding]::UTF8.GetByteCount()` 算一遍再 publish。

## 0.6.6

- 默认关闭「转发人物的话」(`relayPerson`)：之前只有「转发桌宠的话」默认关，现在两边都默认关。要让桌宠自动把你说的话（打字、语音转写）转交给 DSH，需要手动在配置里开回去；**这是安全默认值，避免未经审视的自动转交**
- ⚠️ **安全提醒（DSH 侧）**：如果你同时在用 DSH 侧的 `coopanion-connector-dsh` Host 插件，请把它升到 **v0.2.9**（仅 GitHub 分发：`https://github.com/blacksunshy/coopanion-connector-dsh`）。旧版存在 CSWSH 安全漏洞——任意网页可构造 WS 升级请求劫持桌宠与 DSH 之间的桥接（漏洞详情见 connector 仓库 issue #6）。v0.2.9 已修复，升级后建议确认桥接还能正常连上

## 0.6.5

- 补上 DSH 侧的版本要求：**「固定到当前会话」与 `dsh_pick_session` 需要 Host 侧插件 `coopanion-connector-dsh` ≥ 0.2.4**
- 该 Host 插件**只在 GitHub 分发**（`https://github.com/blacksunshy/coopanion-connector-dsh`），**没有发布到 npm**——DSH 插件市场里来源要填仓库地址，不要填 npm 包名；两边版本要配对，桌宠侧用本版（0.6.5）
- 补回 0.6.4 的说明：0.6.4 的 npm 包内 CHANGELOG.md 漏了 0.6.4 段，所以市场详情页当时读不到，这次随 0.6.5 一并带上

## 0.6.4

- 补上 `package.json` 里缺失的 `homepage` 与 `bugs` 字段：Co 扩展市场卡片现在能显示「项目主页」和「问题反馈」两个链接（此前只有 fatfish 没有，其它扩展都有）
- 扩写市场里的简介文案，中英双语：说明这是「DSH 对话 + 语音朗读」的复合包，以及桥接这半边需要先装 DSH Host 插件（`coopanion-connector-dsh`）
- 补 `keywords`，方便在扩展市场里被搜到（tts / voice / edge-tts / dsh / bridge / desktop-pet）

## 0.6.3

- 新增 DSH 桥接面板：「固定到当前会话 / 解除固定 / 刷新测试」三颗按钮，详情见 README 的「桥接面板」段
- 固定会话后，DSH 默认 owner 切到别的会话时桌宠自动 `pick` 回来，不跟着跑
- 刷新测试按钮强制读一次 bridge 状态，标注 session id / model 是否有变化
- 修复面板按钮永远灰色：此前 `setAttribute('disabled', …)` 两个分支都返回空串，等于无条件禁用；改为 `toggleAttribute('disabled', 布尔值)`
- 修复 invoke 期间 3 秒轮询把按钮状态刷回去的竞态：bind/unbind 期间 `show()` 跳过按钮刷新

> ⚠️ 固定会话功能**仅在 DSH 桌面版（Electron）里可靠**，CLI 模式（`dsh web --no-open`）会话重启即丢，固定的 session id 会失效。

## 0.6.2

- 修复 DSH 换了端口后要等很久才连上：此前只在「连接失败」后才扫端口，且扫空了要等 20 秒冷却，实测能空等 80 秒。现在启动时先扫一次（不再等第一次连接失败），扫空了按 3 秒起步、翻倍到 30 秒重试，找到就立刻重连
- 记住上次连上的端口（`<dataDir>/fatfish-bridge.json`）：Co 重启而 DSH 没重启时直接连旧端口，不再扫一遍；DSH 重启后该端口失效，回落到扫描，只多一条连接被拒的日志
- 全段扫描的并发从 512 降到 64：本机实测扫描耗时几乎不变，但避免部分 Windows 环境因瞬间句柄/临时端口耗尽而整个扫描失败
- 升级握手被 DSH 拒绝时补一条日志：`DSH bridge upgrade rejected: HTTP <状态码>`（503 通常意味着 DSH 的 web server 在、但插件没接管这条升级），不再只表现为一句 socket 断开

## 0.6.1

- 修复 `dsh_pick_session` 没有写进自描述：运行时一直提示「工具不在 describe.tools 里」，World 页的工具列表也看不到它。现在和 `dsh_send`、`tts_hush` 一样正常列出
- 修复网络抖动后一直没声音：合成失败（如 Edge TTS 连接超时）后不再复用那条坏掉的 WebSocket，会自动换新连接重试一次，仍失败才跳过这句并进入冷却；此前坏连接会一直留在手里，往往要等 World 重启才恢复
- 语音包下拉在英文界面显示英文标签
- 语音包说明写明：「自定义」沿用你现有的音色、语速、音高与音量，升级不会改动它们

## 0.6.0

- 新增「语音包」：一套现成的音色、语速、音高与音量组合，选一个就整体生效（温柔女声、活泼少女、少年音、播音腔、东北口音、陕西口音、粤语女声、台湾女声、English）。选「自定义」才用你自己调的几项
- 新增「音高」设置，语速多了 ±5% 两档
- 音色列表补全：新增陕西晓妮、台湾曉雨、台湾雲哲、粤语曉佳；移除已下线的晓墨（旧版本选到它会合成失败、没有声音）
- 列表外的 Edge TTS 音色仍可让 Coo 手填

## 0.5.0

- 新增 `dsh_pick_session` 工具：把桌宠说话的对象切到指定的 DSH 会话（按 id）。默认桌宠跟着最新的会话走，归档当前会话后可用它切回某个还开着的旧会话；会话不存在会被拒绝。需要 Host 侧 coopanion-connector-dsh ≥ 0.2.0 才支持

## 0.4.0

- 新增 DSH 断线自动找回（来自 @hitenkeifans 的 PR #4）：DSH 桌面端每次启动都换临时端口，配置的地址会失效。现在连不上时会扫回环临时端口段（49152–65535，约 2 秒、20 秒冷却、只在断线后扫），用 `/coopanion/status` 认出 Host 后自动改地址重连；发现的地址失效时回落到配置地址。测试可用 `discover: false` 关掉

## 0.3.9

- 修复语音合成完全失效：微软把 Edge 朗读接口的认证升级为 Sec-MS-GEC v2，且 Akamai 边缘节点对「不像 Edge 客户端」的握手直接回 HTTP 200 拒绝升级（报 `Unexpected server response: 200`）。vendor 内的 `MsEdgeTTS` 升级为 v2 token（CS64+SHA256 两段式，算法移植自 readest PR #6751 / rany2/edge-tts PR #492，含官方测试向量），`Sec-MS-GEC-Version` 升到 `2-`，握手头补齐到 Edge 客户端全套（`Cookie: muid`、`Sec-CH-UA*`、`Sec-Fetch-*` 等——Electron 宿主比普通 Node 更挑，只补部分头仍会 200，见 issue #2）。升级后需完全重启 Coopanion（必要时清 `data\tmp\tsx-windows` 与 `data\tmp\node-compile-cache`）

## 0.3.8

- 修 0.3.7 的头像图在扩展市场不显示：图标超过了官方索引仓收录的 512KB 上限（640KB 被拒收，catalog 里没有 icon 字段），重制为 256×256 / 约 180KB，本地卡片与市场卡片都能取到图

## 0.3.7

- 扩展卡片有了自己的头像（`cortico.icon`：蓝发女仆抱大肥鲸，512×512），不再是淡色的 Cortico 默认标志；新建部署时也会被复制成 bot 的头像

## 0.3.6

- 简介补上平台说明：朗读支持 Windows 与 macOS（0.3.5 只写进了更新说明和 README，扩展市场卡片上看不到）

## 0.3.5

- 朗读支持 macOS：播放改走系统自带的 `afplay`（Windows 仍走 winmm MCI），行为一致——播完即结束、新句打断旧句、`tts_hush` 停播清队；其余平台合成可用但暂无播放通道，维持跳过并记一次日志

## 0.3.4

- 桥接从未连上过 DSH 时不再积攒待发队列：启动后 30 秒内（宽限期）句子照旧排队等一个迟到的 DSH；宽限期过了还没连上（没装/没开 DSH Host 的朗读用户），之后说话静默放行——不再积 16 条、不再逐句推"被丢下"通知、不再用 flush 反复唤醒 bot。桥接只要连上过一次，断线期间的排队与补发行为保持不变

## 0.3.3

- `relayPet` 开启时，桌宠自己的话转交后不再推"已转交"通知：bot 收到这类通知只会接话评论（"我看到你说的话被转过去了"），造成来回接话；桌宠的话 bot 没有理由重发，静默转交即可（用户的话照旧推通知，防重复 `dsh_send`）

## 0.3.2

- 转交失败细分为两类：桥没连上、写入被拒的句子照旧排队补发；超时或被 DSH 拒绝的句子不再盲目重发（可能已在 DSH 会话里，重发会造成同一句出现两次），改为推一条通知，由 bot 判断是否用 `dsh_send` 重发
- 待转交队列满丢句时不再静默：推一条通知说明丢下了哪一句

## 0.3.1

- `relayPet`（转发桌宠的话）开关真正生效：开启后桌宠自己在气泡里说的话也转交给 DSH；默认仍是关闭
- 桥接补上语音转写：你说的话无论是打字还是语音识别（`desktop-pet.speech`），都会转交给 DSH，与配置说明一致
- 桥接改为只转发启动之后的新消息：重启不再补发之前没交出去的旧话；启动时还没连上 DSH 的那几句会先排队，连上后补发（队列上限 16 条），不再直接丢掉
- `tts_hush` 改为停下正在播的句子并清空整个朗读队列，排队中的句子不再继续念
- 新增环境提示词声明（`promptDocs` 的 `role: 'envPrompt'`）：`dsh.status` / `tts.status` 两个变量与 DSH 环境说明现在真正进入 bot 的 system 提示词
- CHANGELOG.md 进入 npm 包的 `files`，扩展市场可以读到各版本更新说明

## 0.3.0

- 升到 Cortico 扩展契约 world api 6：World 的 `console()` 改名 `webUi()`，manifest 的 `consoleClient` 改名 `webUiClient`，面板源码目录 `src/console/` 改名 `src/webui/`，产物改名 `dist/webui.js`
- 新增 `describe.json` 自描述（工具 dsh_send / tts_hush 与事件 fatfish.notice 的声明），扩展市场只读它、不执行包代码
- package.json 新增市场字段：`locales`（中英显示名与简介）、`tags: ["requires-extension"]`（依赖其他扩展）
- 简介重写成小白话：第一句讲清"和 DeepSeek Harness（DSH）对话让它帮你干活写代码，宠物回复时用内置语音包读出声"，并写明桥接需要先装 DSH 的 Host 插件；README 加"不会装？把仓库地址交给 AI 助手带你装"的引导

## 0.2.2

- 音色下拉修复：扩展通过 World 的 `configOptions` 自喂 16 个音色候选，不再依赖应用侧接线，应用升级不再弄丢音色列表

## 0.2.1

- 把 msedge-tts（MIT）vendor 进 `src/vendor/msedge-tts/`，依赖只剩纯 JS 的 `ws`，无构建脚本，任何环境从扩展市场安装都不再被 pnpm 构建脚本拦截报红

## 0.2.0

- 更名 cortico-world-fatfish 首发 npm：DSH 桥接 + Edge TTS 语音朗读复合包

## 0.1.1

- 首个 GitHub Release（原 cortico-world-tts）
