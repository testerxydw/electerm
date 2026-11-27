// Parse the hostname so userinfo and lookalike suffixes cannot pass as loopback.
export function isLoopbackAIBaseURL (baseURL) {
  let hostname = ''
  try {
    hostname = new URL(String(baseURL || '')).hostname.toLowerCase()
  } catch (_) {
    return false
  }
  return ['localhost', '127.0.0.1', '0.0.0.0', '[::1]', '::1'].includes(hostname)
}

export function isAICredentialMissing (config = {}) {
  const missing = typeof config.apiKeyAI !== 'string' || !config.apiKeyAI.trim()
  return missing && !isLoopbackAIBaseURL(config.baseURLAI)
}

export function preserveAIKey (values, previousValues = {}) {
  const next = { ...values }
  const blank = typeof next.apiKeyAI !== 'string' || !next.apiKeyAI.trim()
  const previousKey = previousValues.apiKeyAI
  if (blank && typeof previousKey === 'string' && previousKey.trim()) {
    next.apiKeyAI = previousKey
  }
  return next
}
