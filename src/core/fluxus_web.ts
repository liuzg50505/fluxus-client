interface ApiFunctionDefinition {
    name : string
    method : string
    parameters : Array<string>
}

interface RequestInterceptor {
    condition: (data: any, statusCode: number, respHeaders: any) => boolean

    callback: (data: any, statusCode: number, respHeaders: any) => any

    replay?: boolean
}

type ApiDefinition = {
    name : string,
    method : string,
    parameters : string[]
}


type WebApiDefinition = {
    apiList : ApiDefinition[]
}


let default_header: Record<string, string> = {
    "Content-Type": "application/json",
}

let requestInterceptors: Array<RequestInterceptor> = []

export async function makeRequest(url: string, json_data: any, method: string = 'post', timeout = 60000) {
    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), timeout)

    try {
        const options: RequestInit = {
            method: method.toUpperCase(),
            headers: default_header,
            signal: controller.signal,
        }

        if (method.toLowerCase() !== 'get' && json_data !== undefined) {
            options.body = JSON.stringify(json_data)
        }
        const response = await fetch(url, options)
        clearTimeout(timeoutId)

        const status = response.status
        const headers: Record<string, string> = {}
        response.headers.forEach((value, key) => {
            headers[key] = value
        })

        let data: any
        const contentType = response.headers.get('content-type')
        if (contentType && contentType.includes('application/json')) {
            data = await response.json()
        } else {
            data = await response.text()
        }

        // 处理拦截器
        for (const interceptor of requestInterceptors) {
            if (interceptor.condition(data, status, headers)) {
                if (interceptor.replay) {
                    await interceptor.callback(data, status, headers)
                    // 重试请求
                    const timeoutId2 = setTimeout(() => controller.abort(), timeout)
                    const retryResponse = await fetch(url, options)
                    clearTimeout(timeoutId2)

                    const retryStatus = retryResponse.status
                    const retryHeaders: Record<string, string> = {}
                    retryResponse.headers.forEach((value, key) => {
                        retryHeaders[key] = value
                    })

                    let retryData: any
                    const retryContentType = retryResponse.headers.get('content-type')
                    if (retryContentType && retryContentType.includes('application/json')) {
                        retryData = await retryResponse.json()
                    } else {
                        retryData = await retryResponse.text()
                    }

                    return retryData
                } else {
                    return await interceptor.callback(data, status, headers)
                }
            }
        }

        return data
    } catch (error: any) {
        clearTimeout(timeoutId)
        if (error.name === 'AbortError') {
            throw new Error(`Request timeout after ${timeout}ms`)
        }
        throw error
    }
}

function createWebApiFunction(webApiUrl: string, funcDef: ApiFunctionDefinition, timeout: number) {
    return async function (params: any = {}) {
        let postBody: any = {};
        for (let paramName of funcDef.parameters) {
            // 只添加用户传入的参数，未传入的参数不添加到 postBody
            if (params[paramName] !== undefined) {
                postBody[paramName] = params[paramName];
            }
        }
        return await makeRequest(webApiUrl, postBody, funcDef.method, timeout);
    }
}

export function initializeFluxus(webApiContext: Record<string, any>, webApiDefinition: WebApiDefinition, baseUrl: string, timeout = 60000) {
    for (let apiDefinition of webApiDefinition.apiList) {
        let apiPath = apiDefinition.name
        if (apiPath.startsWith('/')) {
            apiPath = apiPath.substring(1)
        }
        let curContext: Record<string, any> = webApiContext
        let parts = apiPath.split('/')
        for (let i = 0; i < parts.length - 1; i++) {
            const key = parts[i]!
            if (!(key in curContext)) {
                curContext[key] = {}
            }
            curContext = curContext[key]
        }

        const last = parts[parts.length - 1]!
        curContext[last] = createWebApiFunction(baseUrl + apiDefinition.name, apiDefinition, timeout)
    }
}

export function setFluxusJWTToken(token: string) {
    if (token == null || token.trim() == "") {
        delete default_header['Authorization']
    } else {
        default_header['Authorization'] = token;
    }
}

export function registerFluxusRequestInterceptor(interceptor: RequestInterceptor) {
    if (requestInterceptors.indexOf(interceptor) !== -1) {
        return
    }
    requestInterceptors.push(interceptor)
}
