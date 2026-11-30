import { useEffect, useRef, useState } from 'react';
import { Plug, X } from 'lucide-react';

type Connection = { id: string; name: string | null; redirect: string; expires: string };
type Details = { url: string | null; connections: Connection[] };
export function McpConnections() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        title="Подключения MCP"
        aria-label="Подключения MCP"
        onClick={() => setOpen(true)}
      >
        <Plug size={17} />
      </button>
      {open && <ConnectionsDialog close={() => setOpen(false)} />}
    </>
  );
}

function ConnectionsDialog({ close }: { close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [data, setData] = useState<Details>();
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    const dialog = ref.current!;
    if (dialog.showModal) dialog.showModal();
    else dialog.setAttribute('open', '');
    const controller = new AbortController();
    fetch('/api/mcp/connections', { signal: controller.signal })
      .then(async (r) => {
        if (!r.ok) throw new Error();
        setData(await r.json());
      })
      .catch(() => {
        if (!controller.signal.aborted) setError('Не удалось загрузить подключения.');
      });
    return () => {
      controller.abort();
      dialog.close?.();
    };
  }, []);
  async function revoke(id: string) {
    try {
      const res = await fetch('/api/mcp/connections/' + id, { method: 'DELETE' });
      if (!res.ok) throw new Error();
      setData(
        (current) => current && { ...current, connections: current.connections.filter((c) => c.id !== id) },
      );
      setError('');
    } catch {
      setError('Не удалось отозвать доступ.');
    }
  }
  return (
    <dialog ref={ref} className="model-settings-dialog" aria-label="Подключения MCP" onCancel={close}>
      <div className="mcp-connections">
        <div className="model-settings-heading">
          <h2>Подключения MCP</h2>
          <button className="icon-button" onClick={close} aria-label="Закрыть">
            <X size={18} />
          </button>
        </div>
        {data?.url && (
          <>
            <p>
              Добавьте этот адрес в MCP-клиент как сервер Streamable HTTP. Клиент откроет браузер для
              подтверждения доступа.
            </p>
            <label>
              Адрес сервера
              <input readOnly value={data.url} onFocus={(e) => e.target.select()} />
            </label>
            <button
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(data.url!);
                  setCopied(true);
                } catch {
                  setError('Выделите адрес и скопируйте его вручную.');
                }
              }}
            >
              {copied ? 'Скопировано' : 'Скопировать адрес'}
            </button>
            <h3>Клиенты с доступом</h3>
            {data.connections.length === 0 && <p>Активных подключений пока нет.</p>}
            {data.connections.map((c) => (
              <div key={c.id} className="mcp-connection">
                <strong>{c.name || 'MCP-клиент'}</strong>
                <small>{c.redirect}</small>
                <small>Доступ до {new Date(c.expires).toLocaleString('ru')}</small>
                <button onClick={() => void revoke(c.id)}>Отозвать доступ</button>
              </div>
            ))}
          </>
        )}
        {data && !data.url && (
          <p>Для подключения администратору нужно задать публичный адрес приложения в MCP_PUBLIC_URL.</p>
        )}
        {!data && !error && <p>Загружаем подключения…</p>}
        {error && <p role="alert">{error}</p>}
      </div>
    </dialog>
  );
}
