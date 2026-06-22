# fluxus-client

fluxus-server的官方客户端库，提供类型安全的API调用、数据库操作和服务端代码执行功能。

## 特性

- 🔒 **类型安全**：完整的TypeScript类型支持
- 🚀 **自动生成**：自动从服务端生成类型定义和API客户端代码
- 💾 **数据库操作**：`FluxusDb` 驱动的类型安全数据库壳层，底层复用 Mongoose 类型
- ⚡ **服务端执行**：支持 `fluxusExec` 和 `fluxusFunc`
- 🔌 **Vite集成**：内置Vite插件，开箱即用
- 🛠️ **CLI工具**：命令行工具辅助开发

## 安装

```bash
bun add @fluxus/client
```

## 快速开始

### 1. 配置Vite插件

在 `vite.config.ts` 中添加插件：

```typescript
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { fluxusExecPlugin } from '@fluxus/client/vite-plugin'
import path from 'node:path'

export default defineConfig({
  plugins: [
    vue(),
    fluxusExecPlugin(path.resolve(__dirname, '../EnServer'))
  ]
})
```

### 2. 生成Stub文件

```bash
bunx fluxus-client generate-stubs --server-url=http://localhost:3000
```

### 3. 初始化客户端

```typescript
import { initializeFluxus } from '@fluxus/client'
import { fluxus, fluxusDefinition } from './fluxus_stubs/fluxus'
import { API_BASE_URL } from './config'

initializeFluxus(fluxus, fluxusDefinition, API_BASE_URL, 60000)
```

### 4. 使用API

```typescript
// 调用API
const result = await fluxus.user.login({
  username: 'admin',
  password: 'password'
})

// 数据库操作
import type { FluxusDb } from '@fluxus/client'
import type { DbModel } from './fluxus_stubs/fluxus'

const fluxusdb = {} as FluxusDb<DbModel>

const users = await fluxusdb.Auth
  .find({ role: 'user' })
  .sort({ createTime: -1 })
  .limit(10)
  .exec()

// 服务端代码执行
import { FluxusExec } from '@fluxus/client'

const fluxusExec = new FluxusExec<FluxusEnvContext>(API_BASE_URL, 60000)

const data = await fluxusExec.fluxusExec(async (ctx) => {
  const { fluxusdb } = ctx
  return await fluxusdb.Auth.findOne({ username }).exec()
})
```

## Schema / Model 命名约定

服务端会把 `schemas` 里的 `z.object(...)` 定义转换成真正的数据库 collection / model。

- `XXXSchema` 适合用于会生成 collection 的对象模型，例如 `UserSchema`
- `z.enum(...)`、`z.literal(...)`、纯类型辅助定义不会生成 collection，不要命名成 `XXXSchema`
- 如果只是枚举或类型常量，建议直接使用 `TestPointExamType` 这样的名字

```typescript
// ✅ 会生成 collection
export const UserSchema = z.object({
  name: z.string()
})

// ✅ 纯类型，不生成 collection
export const TestPointExamType = z.enum([
  'reading',
  'cloze',
  'grammar',
  'seven_select_five'
])
```

## API文档

### 核心API

#### initializeFluxus

初始化Fluxus客户端。

```typescript
initializeFluxus(
  fluxus,                    // 从自动生成的fluxus.ts导入
  fluxusDefinition,          // 从自动生成的fluxus.ts导入
  'http://localhost:3000',   // API基础URL
  60000                      // 请求超时时间，单位毫秒，默认 60000
)
```

#### setFluxusJWTToken

设置或清除后续 API 请求使用的 Authorization header。

```typescript
import { setFluxusJWTToken } from '@fluxus/client'

setFluxusJWTToken(token)
setFluxusJWTToken('')
```

#### registerFluxusRequestInterceptor

注册客户端请求拦截器。拦截器可以按响应内容或状态码触发回调，也可以在回调后重放请求。

```typescript
import { registerFluxusRequestInterceptor } from '@fluxus/client'

registerFluxusRequestInterceptor({
  condition(data, statusCode) {
    return statusCode === 401 || data?.error === 'UNAUTHORIZED'
  },
  callback() {
    localStorage.removeItem('token')
    window.location.href = '/login'
  },
  replay: false
})
```

### 数据库API

#### FluxusDb

`FluxusDb<T>` 是客户端暴露的唯一数据库类型。它保留现有 `fluxusdb.Auth` 这种访问方式，但内部类型能力直接沿用 Mongoose。

```typescript
import type { FluxusDb } from '@fluxus/client'
import type { DbModel } from './fluxus_stubs/fluxus'

const fluxusdb = {} as FluxusDb<DbModel>
```

#### 常用用法

```typescript
// 查询
const users = await fluxusdb.Auth
  .find({ role: 'user' })
  .sort({ createTime: -1 })
  .limit(10)
  .exec()

// 单个查询
const user = await fluxusdb.Auth.findOne({ username }).exec()

// 只取轻量结果
const leanUser = await fluxusdb.Auth.findOne({ username }).lean().exec()

// 插入
const newUser = await fluxusdb.Auth.insertOne({
  username: 'test',
  role: 'user'
})

// 更新
await fluxusdb.Auth.updateOne(
  { _id: userId },
  { $set: { lastLoginAt: new Date() } }
)

// 删除
await fluxusdb.Auth.deleteOne({ _id: userId })
```

### fluxusExec

在服务端执行代码。

**初始化：**
```typescript
import { FluxusExec } from '@fluxus/client'

// 创建 FluxusExec 实例
export const fluxusExec = new FluxusExec<FluxusEnvContext>(API_BASE_URL, 60000)
```

**使用方式：**
```typescript
const data = await fluxusExec.fluxusExec(async (ctx) => {
  const { fluxusdb } = ctx

  // 自动捕获外部变量
  const testId = 'abc123'

  const reading = await fluxusdb.NCEEReading
    .findOne({ uid: testId })
    .exec()

  return reading
})
```

### fluxusFunc

声明可复用的服务端函数。

可以把两者理解为：

- `fluxusExec`：立即执行一段服务端逻辑
- `fluxusFunc`：声明一个可复用的服务端函数，再由客户端或其他服务端函数调用

**使用方式：**
```typescript
const findReadings = fluxusExec.fluxusFunc(async (ctx, limit: number) => {
  const { fluxusdb } = ctx

  return await fluxusdb.NCEEReading
    .find({})
    .select(['uid', 'data.level', 'data.articleGenre'])
    .limit(limit)
    .lean()
    .exec()
})

const readings = await findReadings(5)
```

**在 `fluxusExec` 内部调用：**
```typescript
const findReadings = fluxusExec.fluxusFunc(async (ctx, limit: number) => {
  const { fluxusdb } = ctx
  return await fluxusdb.NCEEReading.find({}).limit(limit).lean().exec()
})

const result = await fluxusExec.fluxusExec(async (ctx) => {
  void ctx
  const readings = await findReadings(3)
  console.log(readings)
  return readings
})
```

**重要规则：**
- `fluxusFunc` 必须声明在模块顶层的 `const` 里，不能放在函数体、条件分支或其他局部作用域中
- `fluxusFunc` 不允许捕获普通外部变量
- `fluxusFunc` 需要的数据必须通过参数传入
- `fluxusFunc` 允许直接调用其他已声明的 `fluxusFunc`
- `fluxusFunc` 内部调用其他服务端函数时，要求引用必须是可静态解析的直接调用

**错误示例：**
```typescript
const limit = 5

const findReadings = fluxusExec.fluxusFunc(async (ctx) => {
  const { fluxusdb } = ctx
  return await fluxusdb.NCEEReading.find({}).limit(limit).lean().exec()
})
```

上面这段会在编译期报错，因为 `limit` 是普通外部变量。

**正确示例：**
```typescript
const findReadings = fluxusExec.fluxusFunc(async (ctx, limit: number) => {
  const { fluxusdb } = ctx
  return await fluxusdb.NCEEReading.find({}).limit(limit).lean().exec()
})
```

**受支持的服务端函数引用写法：**
```typescript
export const createUser = fluxusExec.fluxusFunc(async (ctx, name: string) => {
  return await ctx.fluxusdb.User.insertOne({ name })
})

import { createUser as addUser } from './server-functions'

const runDemo = fluxusExec.fluxusFunc(async (ctx) => {
  void ctx
  return await addUser('jason')
})
```

**第一版不支持的写法：**
```typescript
const f = createUser
await f('jason')
```

```typescript
const funcs = { createUser }
await funcs.createUser('jason')
```

```typescript
import * as userFuncs from './server-functions'
await userFuncs.createUser('jason')
```

这些写法无法稳定做静态解析，会在编译期报错。

#### FluxusTaskRunner

用于直接运行服务端任务。

```typescript
import { FluxusTaskRunner } from '@fluxus/client'

const taskRunner = new FluxusTaskRunner(API_BASE_URL, 60000)
const result = await taskRunner.runTask('task-id', { foo: 'bar' })
```

**重要规则：**
- **❌ 禁止在 `fluxusExec.fluxusExec()` 函数内部使用 Vue 3 响应式对象**
  - 不能直接使用 `ref`、`reactive`、`computed` 等响应式对象
  - 不能使用 `.value` 访问 ref 的值
  
- **✅ 正确的做法：在调用 `fluxusExec.fluxusExec()` 之前，先提取响应式对象的值到普通变量**

**错误示例：**
```typescript
// ❌ 错误：直接在函数内使用 ref
const contextMenu = ref({ word: 'hello', translation: '你好' })

await fluxusExec.fluxusExec(async (ctx) => {
  const { fluxusdb } = ctx
  return await fluxusdb.User.insertOne({
    word: contextMenu.value.word,  // ❌ 错误：contextMenu 是 ref
    translation: contextMenu.value.translation
  })
})
```

**正确示例：**
```typescript
// ✅ 正确：先提取值到普通变量
const contextMenu = ref({ word: 'hello', translation: '你好' })

const word = contextMenu.value.word
const translation = contextMenu.value.translation

await fluxusExec.fluxusExec(async (ctx) => {
  const { fluxusdb } = ctx
  return await fluxusdb.User.insertOne({
    word,  // ✅ 正确：使用普通变量
    translation
  })
})
```

**其他注意事项：**
- `fluxusExec.fluxusExec()` 调用会被 Vite 插件自动转换为远程函数调用
- `fluxusExec.fluxusFunc()` 调用也会被 Vite 插件自动转换为服务端函数代理
- 闭包变量（如 `testId`）会被自动捕获并传递到服务端，但前提是它们必须是可序列化的普通值
- **❌ 禁止捕获或传入 `function`、箭头函数、class 实例、Vue 响应式对象、DOM 节点等不可序列化值**
- `fluxusFunc` 的参数也必须是普通的 JSON 可序列化数据
- 不要直接调用 `__fluxusExec__()` 方法，这是 Vite 插件转换后的内部实现
- 不要直接调用 `__fluxusFunc__()` 方法，这是 Vite 插件转换后的内部实现

### 浏览器缓存包装器

如果某些 `fluxusExec` 返回的是稳定的只读内容，可以使用缓存包装器：

```typescript
import { createCachedFluxusExec, FluxusExec } from '@fluxus/client'

const cachedFluxusExec = createCachedFluxusExec(new FluxusExec(API_BASE_URL, 60000), {
  defaultTtlSeconds: 15 * 24 * 3600,
  defaultVersion: 'v1',
  cacheEnabled: true
})

const reading = await cachedFluxusExec
  .scope('')
  .ttl(15 * 24 * 3600)
  .fluxusExec(async (ctx) => {
  const { fluxusdb } = ctx
  return await fluxusdb.NCEEReading.findOne({ uid }).exec()
})
```

- `ttl()` 的单位是秒
- `ttl()` 会返回一个新的包装器实例，不会修改全局状态
- `cacheEnabled: false` 时会跳过所有缓存读写，但保留 `ttl()` / `version()` / `scope()` 链式调用形式
- `scope()` 默认是空字符串，空字符串不会参与缓存 key
- 默认情况下缓存会优先使用 IndexedDB，浏览器不可用时会退回到内存存储
- 缓存 key 由 `functionId`、`capturedVars`、`version`、`ttl` 和非空 `scope` 共同决定

**错误示例：**
```typescript
const helpers = {
  formatDate: (value: string) => value.toUpperCase()
}

await fluxusExec.fluxusExec(async (ctx) => {
  const { fluxusdb } = ctx

  // ❌ 错误：helpers 中包含 function，不能被安全序列化并传到服务端
  return await fluxusdb.User.findOne({ username: helpers.formatDate('admin') }).exec()
})
```

**正确示例：**
```typescript
const username = 'admin'

await fluxusExec.fluxusExec(async (ctx) => {
  const { fluxusdb } = ctx

  // ✅ 正确：只捕获普通字符串/数字/对象等可序列化值
  return await fluxusdb.User.findOne({ username }).exec()
})
```

## CLI工具

### generate-stubs

生成TypeScript stub文件。

```bash
bunx fluxus-client generate-stubs [options]

Options:
  --server-url, -s  Fluxus server URL (default: http://localhost:3000)
  --output, -o      Output directory (default: ./src/fluxus_stubs)
```

### validate-config

验证配置文件。

```bash
bunx fluxus-client validate-config [options]

Options:
  --config, -c  Path to vite.config.ts (default: ./vite.config.ts)
```

## 项目结构

```
fluxus-client/
├── src/
│   ├── core/              # 核心功能
│   │   ├── fluxus_web.ts
│   │   ├── fluxus_exec.ts
│   │   ├── fluxusdb_client.ts
│   │   ├── fluxus_task_runner.ts
│   │   └── cached_fluxus_exec.ts
│   ├── vite-plugin/       # Vite插件
│   └── cli/               # CLI工具
├── tests/                 # 测试
├── package.json
└── README.md
```

## 开发

```bash
# 安装依赖
bun install

# 构建
bun run build

# 开发模式
bun run dev
```

## License

MIT

## 支持

如有问题，请提交Issue或联系维护者。
