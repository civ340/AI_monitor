/**
 * monitor 自己的機密環境變數（LINE 推播憑證 AIM_LINE_CHANNEL_TOKEN / AIM_LINE_TO 等）絕不傳給子程序。
 *
 * server/ 裡每一個 spawn / execFile 都必須明確帶 `env: scrubSecrets(...)`：
 * 不帶 env 的話 Node 會讓子程序繼承整個 process.env，憑證就跟著出去了
 * （VS Code 終端機／擴充套件／agent 跑一次 `env`／`set` 就可能把 token 寫進對話紀錄）。
 */

export type Env = Readonly<Record<string, string | undefined>>;

/** 機密命名空間前綴（小寫比對） */
export const SECRET_ENV_PREFIX = "aim_line_";

/** Windows 的環境變數名稱不分大小寫，所以一律以小寫比對 */
export function isSecretEnvKey(key: string): boolean {
  return key.toLowerCase().startsWith(SECRET_ENV_PREFIX);
}

/**
 * 回傳拿掉機密變數的新物件（不改動傳入的 env）；值為 undefined 的一併略過。
 * 其餘變數（PATH、SystemRoot、PSModulePath…）原樣保留，子程序才能正常運作。
 */
export function scrubSecrets(env: Env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || isSecretEnvKey(k)) continue;
    out[k] = v;
  }
  return out;
}
