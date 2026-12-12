/**
 * Harness messages -> OpenAI chat-completions wire messages.
 *
 * The harness hands the adapter a durable message list whose content is an
 * array of typed blocks. Everything a local small model can actually use
 * travels; anything it cannot (images on a text-only runtime) is dropped with a
 * warning rather than turning the whole request into a 400 from the server.
 *
 * @module dsh-local-models/src/messages
 */

function blocksOf(content) {
  if (Array.isArray(content)) return content.filter(block => block && typeof block === 'object')
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  return []
}

function textOf(blocks) {
  return blocks
    .filter(block => block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('')
}

function toolResultsOf(message) {
  return blocksOf(message?.content).filter(block => block.type === 'tool-result')
}

function toolResultText(block) {
  const inner = blocksOf(block?.content)
  const text = textOf(inner)
  if (text !== '') return text
  if (typeof block?.text === 'string') return block.text
  if (typeof block?.output === 'string') return block.output
  return ''
}

/**
 * @param {Array<object>} messages harness messages
 * @param {string|undefined} system the harness system prompt, when the caller
 *   supplies one separately instead of as a `system` message
 * @returns {Array<object>} OpenAI wire messages
 */
export function toChatMessages(messages, system) {
  const out = []
  if (typeof system === 'string' && system.trim() !== '') {
    out.push({ role: 'system', content: system })
  }
  for (const message of messages ?? []) {
    if (!message || typeof message !== 'object') continue
    const blocks = blocksOf(message.content)
    const results = toolResultsOf(message)

    if (results.length > 0) {
      for (const result of results) {
        out.push({
          role: 'tool',
          tool_call_id: String(result.callId ?? result.toolCallId ?? ''),
          content: toolResultText(result) || '(no output)',
        })
      }
      const rest = blocks.filter(block => block.type !== 'tool-result')
      const restText = textOf(rest)
      if (restText !== '') out.push({ role: 'user', content: restText })
      continue
    }

    switch (message.role) {
      case 'system':
      case 'developer': {
        const text = textOf(blocks)
        if (text !== '') out.push({ role: 'system', content: text })
        break
      }
      case 'user': {
        const text = textOf(blocks)
        if (text !== '') out.push({ role: 'user', content: text })
        break
      }
      case 'assistant': {
        const text = textOf(blocks)
        const calls = blocks
          .filter(block => block.type === 'tool-call')
          .map(block => ({
            id: String(block.id ?? ''),
            type: 'function',
            function: {
              name: String(block.name ?? ''),
              arguments: typeof block.arguments === 'string'
                ? block.arguments
                : JSON.stringify(block.arguments ?? {}),
            },
          }))
          .filter(call => call.id !== '' && call.function.name !== '')
        if (text === '' && calls.length === 0) break
        const entry = { role: 'assistant', content: text === '' ? null : text }
        if (calls.length > 0) entry.tool_calls = calls
        out.push(entry)
        break
      }
      default:
        break
    }
  }
  return out
}

/**
 * Harness tool definitions -> OpenAI `tools`.
 *
 * The harness hands over flat `{name, description, parameters}` records, but a
 * tool set re-fed from an OpenAI-shaped caller arrives already wrapped; both
 * spellings are accepted so a tool is never silently lost.
 */
export function toToolDefs(tools) {
  const list = []
  for (const tool of tools ?? []) {
    const source = tool && typeof tool.function === 'object' && tool.function !== null
      ? tool.function
      : tool
    const name = String(source?.name ?? '').trim()
    if (name === '') continue
    const parameters = source.parameters && typeof source.parameters === 'object'
      ? source.parameters
      : { type: 'object', properties: {} }
    list.push({
      type: 'function',
      function: {
        name,
        description: typeof source.description === 'string' ? source.description : '',
        parameters,
      },
    })
  }
  return list
}
