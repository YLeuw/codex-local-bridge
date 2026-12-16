const vscode = require('vscode'),
  fs = require('node:fs'),
  path = require('node:path'),
  { pathToFileURL } = require('node:url');
const { EditorHostClient } = require('./editor-host-client.cjs'),
  { NativeQueueHost } = require('./native-queue-host.cjs');

exports.activate = async function (context) {
  if (vscode.workspace?.isTrusted !== true) return;
  const { LiveDraftWebviews } = require('./live-draft-webview.cjs'),
    { captureNativeDraftStartup } = require('./native-draft-bootstrap.cjs');
  const { NativeViewDiscovery } = require('./native-view-discovery.cjs');
  const rendererRoot = vscode.Uri.file(context.extensionPath);
  const draftFactory = (provider, official = vscode.extensions.getExtension('openai.chatgpt')) =>
    new LiveDraftWebviews({
      provider,
      rendererRoot,
      nativeResourceRoot: (webview) => {
        if (
          official?.id !== 'openai.chatgpt' ||
          official.packageJSON?.name !== 'chatgpt' ||
          official.packageJSON?.publisher !== 'openai'
        )
          throw Error('Official composer resources are unavailable.');
        return webview
          .asWebviewUri(vscode.Uri.joinPath(official.extensionUri, 'webview'))
          .toString();
      },
      resourceUri: (webview) =>
        webview
          .asWebviewUri(vscode.Uri.joinPath(rendererRoot, 'native-resource-entry.cjs'))
          .toString(),
      contextUri: (webview) =>
        webview
          .asWebviewUri(vscode.Uri.joinPath(rendererRoot, 'native-composer-context.cjs'))
          .toString(),
      rendererUri: (webview) =>
        webview
          .asWebviewUri(vscode.Uri.joinPath(rendererRoot, 'live-draft-renderer.cjs'))
          .toString()
    });
  const earlyDrafts = captureNativeDraftStartup({
    extension: vscode.extensions.getExtension('openai.chatgpt'),
    createDraftHost: draftFactory
  });
  context.subscriptions.push({ dispose: () => earlyDrafts.close() });
  // Capture native startup before installation/configuration IO can yield.
  const location = require('./installation-paths.cjs').installationPaths(context.extensionPath),
    install = location.payload,
    runtime = location.runtime;
  // globalStorageUri is profile-specific. Do not copy a personal profile path
  // into source or change the native extension's executable/settings.
  const queuePath = path.join(
    path.dirname(context.globalStorageUri.fsPath),
    'openai.chatgpt',
    'queued-follow-ups.json'
  );
  const output = vscode.window.createOutputChannel('Codex Phone Control queue controls');
  context.subscriptions.push(output);
  const client = new EditorHostClient({
    WebSocketClass: require(path.join(install, 'node_modules', 'ws')),
    getConnection: async () => {
      const config = JSON.parse(
        await fs.promises.readFile(path.join(runtime, 'config.json'), 'utf8')
      );
      if (!Number.isSafeInteger(config.webPort) || config.webPort < 1 || config.webPort > 65535)
        throw Error('Invalid Bridge port.');
      return {
        url: 'ws://127.0.0.1:' + config.webPort + '/api/editor-host',
        token: (await fs.promises.readFile(path.join(runtime, 'backend-token'), 'utf8')).trim(),
        queuePath,
        companionVersion: JSON.parse(
          await fs.promises.readFile(path.join(context.extensionPath, 'package.json'), 'utf8')
        ).version,
        version: vscode.extensions.getExtension('openai.chatgpt')?.packageJSON.version || ''
      };
    },
    getNativeHost: async () => {
      const extension = vscode.extensions.getExtension('openai.chatgpt');
      const views = new NativeViewDiscovery({ extension });
      return new NativeQueueHost({
        queuePath,
        closeDraftDiscovery: () => views.close(),
        getDraftHost: async () => {
          await earlyDrafts.ready;
          const provider = await views.discover(),
            shared = earlyDrafts.get(provider),
            draft = shared || draftFactory(provider, extension);
          // The bootstrap owns captured hosts for the extension lifetime, not
          // the queue transport. Only this facade retires during reconnection.
          return {
            install() {
              if (!shared) draft.install();
            },
            close() {
              if (!shared) draft.close();
            },
            snapshot: (id) => draft.snapshot(id),
            compareAndSet: (body) => draft.compareAndSet(body),
            subscribeQueueReadiness(listener) {
              const source = provider.hostedManager;
              if (
                !source ||
                source.disposed !== false ||
                typeof source.subscribe !== 'function' ||
                typeof source.open !== 'function'
              )
                return () => {};
              // This native subscription reports only host connection status,
              // not streaming progress, and does not open or resume a chat.
              return source.subscribe('local', (state) => {
                if (
                  provider.hostedManager === source &&
                  source.disposed === false &&
                  ['ready', 'unavailable', 'disconnected'].includes(state?.status)
                )
                  listener({ status: state.status });
              });
            }
          };
        }
      });
    },
    loadChannel: async () => {
      const file = path.join(install, 'public', 'channel-crypto.js'),
        url = pathToFileURL(file);
      url.searchParams.set('build', String((await fs.promises.stat(file)).mtimeMs));
      return import(url.href);
    }
  });
  client.on('online', ({ writable }) =>
    output.appendLine(
      writable
        ? 'Native queue controls connected.'
        : 'Native queue is readable; this Codex version does not support queue changes.'
    )
  );
  client.on('offline', () =>
    output.appendLine('Queue connection closed. Reconnecting without restarting Codex.')
  );
  const nativeIdentity = () => {
    const extension = vscode.extensions.getExtension('openai.chatgpt');
    return extension
      ? JSON.stringify([extension.extensionPath, extension.packageJSON.version])
      : null;
  };
  let identity = nativeIdentity();
  const inventoryChanged = () => {
    const next = nativeIdentity();
    if (next !== identity) {
      identity = next;
      client.refresh();
    }
  };
  context.subscriptions.push(
    { dispose: () => client.stop() },
    vscode.commands.registerCommand('codexBridge.refreshQueueConnection', () => client.refresh()),
    vscode.extensions.onDidChange(inventoryChanged)
  );
  client.start();
};
