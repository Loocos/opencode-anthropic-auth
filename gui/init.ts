import plugin from '@opencode/plugin'
import ui from '@opencode/ui'
import { connectClaude } from './claude.ts'

export default plugin.defineWindow((ctx) => {
  const composer = ctx.GetService('Composer')
  const server = ctx.GetService('Server')
  const servers = ctx.GetService('Servers')
  const dialog = ctx.GetService('Dialog')
  const system = ctx.GetService('System')
  const toast = ctx.GetService('Toast')
  const changed = ctx.CreateSignal()
  let busy = false

  function current() {
    const key = servers.Current()
    const directory = composer.Directory()
    if (
      key &&
      directory &&
      composer.Active() &&
      server.IsLive() &&
      server.IsLocal() &&
      server.CanWrite()
    )
      return { server: key, directory }
  }

  async function connect() {
    if (busy) return
    busy = true
    changed.Fire()
    try {
      const connected = await connectClaude({
        current,
        request: (method, path, body, scope) =>
          server.RequestAsync(method, path, body, scope),
        confirm: (project) =>
          dialog.ConfirmAsync({
            title: 'Connect Claude to this project?',
            body: `${project}\n\nSign in with the account you want to use here. Your global login stays unchanged.`,
            confirmLabel: 'Open claude.ai',
          }),
        prompt: (url, project) => {
          system.OpenExternal(url)
          return dialog.PromptAsync({
            title: 'Finish Claude sign-in',
            body: `${project}\n\nPaste the complete authorization code from your browser here.`,
            placeholder: 'Authorization code',
            secret: true,
            confirmLabel: 'Connect',
          })
        },
      })
      if (connected)
        toast.Show({
          title: 'Claude connected to this project',
          description: 'Choose a Claude model in the model picker.',
          variant: 'success',
        })
    } catch {
      // Transport failures can contain sensitive URLs or request details.
      toast.Show({
        title: 'Claude sign-in failed',
        description:
          'Check the active project and try again, or use /connect and choose Claude Pro/Max (this project only).',
        variant: 'error',
      })
    } finally {
      busy = false
      changed.Fire()
    }
  }

  const title = 'Connect Claude to this project'
  ctx.AddSlot({
    id: 'connect-claude',
    at: 'composer.toolbar',
    render(view, props) {
      if (props.compact || !current()) return null
      return view.Memo('connect-claude', String(changed.Version()), () =>
        ui.button({
          text: 'Claude',
          icon: 'plus',
          label: title,
          help: title,
          size: 'small',
          variant: 'ghost',
          loading: busy,
          onPress: view.Handler(connect),
        }),
      )
    },
  })
  ctx.AddMenuItem({
    id: 'project-login',
    menu: 'composer.add',
    title,
    when: () => !!current(),
    enabled: () => !busy,
    run: connect,
  })
})
