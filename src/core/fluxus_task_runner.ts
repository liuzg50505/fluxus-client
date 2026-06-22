import { makeRequest } from './fluxus_web.js'

export class FluxusTaskRunner {
  private apiBaseUrl: string
  private timeout: number

  constructor(apiBaseUrl: string, timeout = 60000) {
    this.apiBaseUrl = apiBaseUrl
    this.timeout = timeout
  }

  async runTask<TParams extends Record<string, any>, TResult = unknown>(
    taskId: string,
    params: TParams
  ): Promise<TResult> {
    const endpoint = `${this.apiBaseUrl}/fluxus_task`
    const response = await makeRequest(endpoint, {
      taskId,
      params
    }, 'post', this.timeout)

    if (response && typeof response === 'object' && (response as any).error) {
      throw new Error((response as any).error)
    }

    return response as TResult
  }
}
