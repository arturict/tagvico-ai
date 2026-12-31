/** Runs once when the web process starts: no credential or document text reaches its log. */
export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { guardConsole } = await import('../services/safeError');
  guardConsole();
}
