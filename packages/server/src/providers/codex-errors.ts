// codex exec --json은 실패 사유(모델 미지원, 인증 등)를 stderr가 아니라 stdout JSONL로 낸다:
//   {"type":"error","message":"..."}
//   {"type":"turn.failed","error":{"message":"..."}}
// stderr만 보면 "exited with code 1: " 처럼 사유 없는 에러가 되므로 여기서 뽑아낸다.
// (item.completed 안의 type:"error" 항목은 경고성이라 제외한다.)
export function extractCodexErrors(stdout: string): string {
  const messages: string[] = [];
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let event: { type?: unknown; message?: unknown; error?: { message?: unknown } };
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const message = event.type === 'error' ? event.message
      : event.type === 'turn.failed' ? event.error?.message
        : undefined;
    if (typeof message === 'string' && message && !messages.includes(message)) {
      messages.push(message);
    }
  }
  return messages.join('; ');
}

// 비정상 종료 메시지에 실을 사유: stdout의 오류 이벤트 + (있으면) stderr.
export function describeCodexFailure(stdout: string, stderr: string): string {
  return [extractCodexErrors(stdout), stderr.trim()].filter(Boolean).join(' | ');
}
