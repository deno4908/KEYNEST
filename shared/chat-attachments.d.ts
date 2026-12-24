export const CHAT_FILE_LIMIT: number;
export const CHAT_FILE_COUNT: number;
export const CHAT_FILE_ACCEPT: string;
export const CHAT_FILE_TYPES: Readonly<Record<string, string>>;
export function chatFileExtension(name: string): string;
export function chatFileSize(bytes: number): string;
export type ChatAttachment = { id: string; name: string; mime: string; bytes: number; width?: number | null; height?: number | null };
