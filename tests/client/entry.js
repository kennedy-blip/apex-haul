/**
 * Mount harness entry for `tests/dom.test.mjs`.
 *
 * Vite compiles the real `App.vue` (with the real plugin chain, the real GLSL
 * inliner and the real CSS) into a self-contained ES module. The jsdom test
 * imports the result and mounts it — so what it exercises is the shipped
 * component graph, not a mock.
 */
import { createApp } from 'vue'
import App from '../../src/App.vue'

/**
 * @param {string|Element} host  selector or element to mount into
 * @param {(err:Error, instance:any, info:string)=>void} [onError]
 */
export function mountApp(host, onError) {
  const app = createApp(App)
  if (onError) app.config.errorHandler = onError
  app.config.warnHandler = onError ? (msg, instance, trace) => onError(new Error(msg), instance, `warn:${trace}`) : undefined
  return app.mount(host)
}
