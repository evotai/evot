// A tunnel can return its own HTML error page instead of an evot reply.
// Only display a short plain-text reason; keep the status for recovery logic.
export async function apiError(response) {
  const status = response.status;
  let message = `Remote request failed (HTTP ${status}).`;
  if (status === 502 || status === 503 || status === 504) {
    message = `Remote gateway unavailable (HTTP ${status}).`;
  } else if (/^text\/plain(?:;|$)/i.test(response.headers.get('content-type') || 'text/plain')) {
    const reason = (await response.text().catch(() => '')).trim();
    if (reason && reason.length <= 300 && !reason.startsWith('<')) message = reason;
  }
  return Object.assign(Error(message), {status});
}

export function closeFailureMessage(error) {
  if (error?.status >= 400 && error.status < 500) return error.message;
  const status = error?.status ? ` (HTTP ${error.status})` : '';
  return `Couldn't confirm whether the window closed${status}. Check the session list before trying again.`;
}
