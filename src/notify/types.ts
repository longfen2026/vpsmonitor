/** 待发送的通知：标题 + 若干行纯文本；url 会渲染成“立即购买”按钮/链接。 */
export interface OutgoingMessage {
  title: string;
  lines: string[];
  url?: string;
  urlText?: string;
}

export interface Notifier {
  readonly name: string;
  send(message: OutgoingMessage): Promise<void>;
}

export interface SendOutcome {
  ok: boolean;
  error?: string;
}
