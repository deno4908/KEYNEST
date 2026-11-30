export type ActionProofRequest = { path: string; body: unknown; resolve: (proof: string) => void; reject: (error: Error) => void };
let present: ((request: ActionProofRequest) => void) | null = null;
let outstanding = false;
export function registerActionProofDialog(listener: (request: ActionProofRequest) => void) {
  present = listener;
  return () => { if (present === listener) present = null; };
}
export function requestActionProof(path: string, body: unknown): Promise<string> {
  if (!present || outstanding) return Promise.reject(new Error('Hãy hoàn tất cửa sổ xác minh giao dịch đang mở rồi thử lại.'));
  outstanding = true;
  return new Promise<string>((resolve, reject) => present!({ path, body, resolve, reject })).finally(() => { outstanding = false; });
}
