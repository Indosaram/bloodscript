import * as vscode from 'vscode';
import {
  LanguageClient,
  LanguageClientOptions,
  ServerOptions,
  TransportKind,
} from 'vscode-languageclient/node';

let client: LanguageClient | undefined;
let missingBinaryNotified = false;

function getServerPath(): string {
  const configured = vscode.workspace
    .getConfiguration('bloodscript')
    .get<string>('serverPath', 'bls')
    .trim();
  return configured.length > 0 ? configured : 'bls';
}

function isMissingBinaryError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const code = (err as { code?: unknown }).code;
  if (code === 'ENOENT') {
    return true;
  }
  const message = (err as { message?: unknown }).message;
  return (
    typeof message === 'string' &&
    (message.includes('ENOENT') ||
      message.includes('not found') ||
      message.includes('not recognized'))
  );
}

async function notifyMissingBinary(serverPath: string): Promise<void> {
  if (missingBinaryNotified) {
    return;
  }
  missingBinaryNotified = true;

  const action = await vscode.window.showWarningMessage(
    `Could not start the BloodScript language server because "${serverPath}" was not found. ` +
      `Install the BloodScript CLI (bls) or configure "bloodscript.serverPath".`,
    'Open Settings',
    'Retry'
  );

  if (action === 'Open Settings') {
    await vscode.commands.executeCommand(
      'workbench.action.openSettings',
      'bloodscript.serverPath'
    );
  } else if (action === 'Retry') {
    missingBinaryNotified = false;
    await startClient();
  }
}

async function startClient(): Promise<void> {
  const serverPath = getServerPath();

  const serverOptions: ServerOptions = {
    command: serverPath,
    args: ['lsp'],
    transport: TransportKind.stdio,
  };

  const clientOptions: LanguageClientOptions = {
    documentSelector: [
      { scheme: 'file', language: 'bloodscript' },
      { scheme: 'file', language: 'bloodscript-markup' },
      { scheme: 'untitled', language: 'bloodscript' },
      { scheme: 'untitled', language: 'bloodscript-markup' },
    ],
    synchronize: {
      fileEvents: vscode.workspace.createFileSystemWatcher('**/*.{bls,blsx,toml}'),
    },
  };

  const nextClient = new LanguageClient(
    'bloodscript',
    'BloodScript Language Server',
    serverOptions,
    clientOptions
  );

  try {
    await nextClient.start();
    client = nextClient;
    missingBinaryNotified = false;
  } catch (err) {
    client = undefined;
    if (isMissingBinaryError(err)) {
      await notifyMissingBinary(serverPath);
      return;
    }
    const detail = err instanceof Error ? err.message : String(err);
    void vscode.window.showErrorMessage(
      `Failed to start BloodScript language server (${serverPath} lsp): ${detail}`
    );
  }
}

async function stopClient(): Promise<void> {
  if (!client) {
    return;
  }
  const active = client;
  client = undefined;
  await active.stop();
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  context.subscriptions.push(
    vscode.commands.registerCommand('bloodscript.restartServer', async () => {
      missingBinaryNotified = false;
      await stopClient();
      await startClient();
      if (client) {
        void vscode.window.showInformationMessage(
          'BloodScript language server restarted.'
        );
      }
    }),
    vscode.workspace.onDidChangeConfiguration(async (event) => {
      if (event.affectsConfiguration('bloodscript.serverPath')) {
        missingBinaryNotified = false;
        await stopClient();
        await startClient();
      }
    })
  );

  await startClient();
}

export async function deactivate(): Promise<void> {
  await stopClient();
}
