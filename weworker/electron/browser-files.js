import path from 'node:path'
import { fail, validDownloadName } from './browser-session.js'

const deny = () => fail('HOST_FILE_DENIED', 'File selection was cancelled or does not match this task.')
const local = value => typeof value === 'string' && path.isAbsolute(value)
  && !/^[/\\]{2}|[\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(value) && path.normalize(value) === value

/** No filesystem probing or absolute default path before the user chooses a
 * file. The native dialog is the authority, not the page or business input. */
export async function chooseBrowserFiles(dialog, action, payload, grant, scope) {
  const tool = grant.toolId
  if (!dialog || !grant.write || !grant.writeAuthorized || !grant.interactiveFiles
    || !['page', 'background'].includes(grant.runner) || !/^[a-z0-9][a-z0-9_.-]{1,199}$/i.test(tool || '')) deny()
  const args = Object.values(grant.args || {}).flat()
  const identity = tool + (grant.accountLabel ? ' · ' + grant.accountLabel : '')
  if (action === 'download') {
    const { filename } = payload
    if (!validDownloadName(filename) || payload.saveAs || payload.path || payload.destination) deny()
    const url = scope(payload.url, grant.origins)
    const requested = args.filter(item => local(item) && path.basename(item) === filename)
    const title = '从 ' + url.origin + ' 下载文件 · ' + identity
    const result = await dialog.showSaveDialog({
      title, message: title, buttonLabel: '允许本次下载', defaultPath: filename,
    })
    const destination = result.filePath
    if (result.canceled || !local(destination) || path.basename(destination) !== filename
      || (requested.length && !requested.includes(destination))) deny()
    return { destination }
  }
  if (!['set_file_input', 'backend_file_read'].includes(action)) deny()
  const files = action === 'set_file_input' ? payload.files : [payload.path]
  if (!Array.isArray(files) || !files.length || files.length > 32 || files.length !== new Set(files).size
    || !files.every(file => local(file) && args.includes(file))) deny()
  const purpose = action === 'set_file_input' ? '上传' : '读取并提供给网站工具'
  const title = '选择要' + purpose + '的文件 · ' + identity
  const result = await dialog.showOpenDialog({
    title, message: title, buttonLabel: '允许本次' + (action === 'set_file_input' ? '上传' : '读取'),
    properties: files.length === 1 ? ['openFile'] : ['openFile', 'multiSelections'],
  })
  if (result.canceled || result.filePaths?.length !== files.length
    || !files.every(file => result.filePaths.includes(file))) deny()
  return { files }
}
