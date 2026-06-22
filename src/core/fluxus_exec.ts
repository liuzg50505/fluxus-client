/**
 * FluxusExec - 在服务端执行代码的工具类
 * 
 * 预编译方案：
 * Vite 插件在编译时提取 fluxusExec 代码，生成唯一的函数ID，
 * 并将代码注册到 fluxus_exec_registry/ 下的 JSON 文件供服务端加载。
 * 运行时只传递函数ID和闭包变量。
 * 
 * 用法:
 *   const fluxusExec = new FluxusExec<YourContextType>('/api')
 *   const n = 22
 *   const result = await fluxusExec.fluxusExec(async (ctx) => {
 *     const { fluxusdb } = ctx
 *     console.log('fluxusExec on server ' + n)
 *     return await fluxusdb.Product.find({ status: 'active' }).exec()
 *   })
 * 
 * 编译后:
 *   const result = await fluxusExec.__fluxusExec__('fn_a1b2c3', { n })
 */

import { makeRequest } from "./fluxus_web.js"


export class FluxusExec<FluxusEnvContext> {
  private apiBaseUrl: string
  private timeout: number

  constructor(apiBaseUrl: string, timeout = 60000) {
    this.apiBaseUrl = apiBaseUrl
    this.timeout = timeout
  }

  /**
   * fluxusExec 函数
   * 
   * 注意：此函数会被 Vite 插件转换为 __fluxusExec__ 调用。
   * 如果在运行时看到此错误，说明 Vite 插件未正常工作。
   * 
   * @param fn 要在服务端执行的异步函数
   * @param _capturedVars 闭包变量（由 Vite 插件自动注入，运行时不需要传入）
   */
  async fluxusExec<T>(
    fn: (ctx: FluxusEnvContext) => Promise<T>,
    _capturedVars?: Record<string, any>
  ): Promise<T> {
    // 如果走到这里，说明 Vite 插件未转换此调用
    throw new Error(
      '[fluxusExec] Not transformed by Vite plugin. ' +
      'Make sure vite-plugin-fluxus-exec is configured in vite.config.ts'
    )
  }

  /**
   * fluxusTask 函数
   *
   * 注意：此函数会被 Vite 插件转换为 __fluxusTask__(functionId, capturedVars) 调用。
   * 如果在运行时看到此错误，说明 Vite 插件未正常工作。
   *
   * @param fn 要在服务端执行的异步函数
   * @param _capturedVars 闭包变量（由 Vite 插件自动注入，运行时不需要传入）
   */
  fluxusTask<T>(
    fn: (ctx: FluxusEnvContext) => Promise<T>,
    _capturedVars?: Record<string, any>
  ): Promise<string> {
    void fn
    void _capturedVars

    throw new Error(
      '[fluxusTask] Not transformed by Vite plugin. ' +
      'Make sure vite-plugin-fluxus-exec is configured in vite.config.ts'
    )
  }

  fluxusFunc<TArgs extends any[], TResult>(
    fn: (ctx: FluxusEnvContext, ...args: TArgs) => TResult | Promise<TResult>
  ): (...args: TArgs) => Promise<Awaited<TResult>> {
    void fn

    throw new Error(
      '[fluxusFunc] Not transformed by Vite plugin. ' +
      'Make sure vite-plugin-fluxus-exec is configured in vite.config.ts'
    )
  }

  fluxusConstant<T>(value: T): T {
    return value
  }
  
  /**
   * 运行时函数 - 由 Vite 插件将 fluxusExec 调用转换为此函数
   */
  async __fluxusExec__<T>(
    functionId: string,
    capturedVars: Record<string, any>
  ): Promise<T> {
    const endpoint = `${this.apiBaseUrl}/fluxus_exec`
    
    const response = await makeRequest(endpoint, {
      functionId,
      vars: capturedVars
    }, 'post', this.timeout)
    
    if (response && typeof response === 'object' && (response as any).error) {
      throw new Error((response as any).error)
    }
    
    return response as T
  }

  async __fluxusTask__(
    functionId: string,
    capturedVars: Record<string, any>
  ): Promise<string> {
    const endpoint = `${this.apiBaseUrl}/fluxus_task`

    const response = await makeRequest(endpoint, {
      functionId,
      vars: capturedVars
    }, 'post', this.timeout)

    if (response && typeof response === 'object' && (response as any).error) {
      throw new Error((response as any).error)
    }

    return (response as any).taskInstanceId as string
  }

  __fluxusFunc__<TArgs extends any[], TResult>(
    functionId: string
  ): (...args: TArgs) => Promise<Awaited<TResult>> {
    return (..._args: TArgs) => {
      void functionId

      throw new Error(
        '[fluxusFunc] Server functions cannot be called directly from client code. ' +
        'Call them inside fluxusExec(...) or another fluxusFunc(...).'
      )
    }
  }

  __fluxusConstant__<T>(value: T): T {
    return value
  }
  
} 
