import { useState } from 'react'
import { Cloud, CloudCheck, RefreshCw, X } from 'lucide-react'
import {
  disconnectGoogle,
  getLastSyncTime,
  getSavedClientId,
  isGoogleConnected,
  saveClientId,
  syncWithGoogleDrive,
} from '../sync/googleDrive'

interface GoogleDriveModalProps {
  onClose: () => void
  onSynced: () => Promise<void>
}

export function GoogleDriveModal({ onClose, onSynced }: GoogleDriveModalProps) {
  const [clientId, setClientId] = useState(() => getSavedClientId())
  const [isSyncing, setIsSyncing] = useState(false)
  const [statusMsg, setStatusMsg] = useState<string | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [lastSync, setLastSync] = useState<number | null>(() => getLastSyncTime())
  const [connected, setConnected] = useState(() => isGoogleConnected())

  const handleSync = async () => {
    const trimmed = clientId.trim()
    if (!trimmed) {
      setErrorMsg('Вставте ваш Google OAuth Client ID')
      return
    }
    saveClientId(trimmed)
    setErrorMsg(null)
    setIsSyncing(true)
    try {
      const res = await syncWithGoogleDrive(trimmed, (msg) => setStatusMsg(msg))
      setConnected(true)
      setLastSync(res.syncedAt)
      await onSynced()
      setStatusMsg(
        `Готово! Відправлено книг: ${res.uploadedBooks}, завантажено: ${res.downloadedBooks}, закладок: ${res.syncedBookmarks}, нотаток: ${res.syncedHighlights}.`
      )
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Помилка синхронізації')
      setStatusMsg(null)
    } finally {
      setIsSyncing(false)
    }
  }

  const handleDisconnect = () => {
    disconnectGoogle()
    setConnected(false)
    setStatusMsg('Відключено від поточної сесії Google Диску.')
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card modal-wide" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div className="modal-title-row">
            {connected ? <CloudCheck size={20} /> : <Cloud size={20} />}
            <h3>Синхронізація з Google Диском</h3>
          </div>
          <button type="button" className="icon-btn" onClick={onClose}>
            <X size={18} />
          </button>
        </div>

        <div className="modal-body">
          <p className="sync-desc">
            Книги, поточна сторінка, закладки та нотатки зберігаються у вашій папці{' '}
            <strong>«Листалка — Книги»</strong> на Google Диску й автоматично
            переносяться між ноутбуком і телефоном.
          </p>

          <label className="field-label">
            <span>Google OAuth Client ID</span>
            <input
              type="text"
              placeholder="1234567890-xxxxx.apps.googleusercontent.com"
              value={clientId}
              onChange={(e) => {
                setClientId(e.target.value)
                saveClientId(e.target.value)
              }}
              disabled={isSyncing}
            />
          </label>

          {!clientId.trim() && (
            <details className="sync-guide" open>
              <summary>Як безкоштовно отримати Client ID за 2 хвилини</summary>
              <ol>
                <li>
                  Відкрийте{' '}
                  <a
                    href="https://console.cloud.google.com/apis/library/drive.googleapis.com"
                    target="_blank"
                    rel="noreferrer"
                  >
                    Google Cloud Console
                  </a>
                  , створіть проєкт і натисніть <strong>Enable</strong> для{' '}
                  <strong>Google Drive API</strong>.
                </li>
                <li>
                  Перейдіть у <strong>APIs &amp; Services → OAuth consent screen</strong>,
                  виберіть <strong>External</strong> і додайте свій Gmail у{' '}
                  <strong>Test users</strong>.
                </li>
                <li>
                  Перейдіть у <strong>Credentials → Create Credentials → OAuth client ID</strong>{' '}
                  → <strong>Web application</strong>.
                </li>
                <li>
                  У <strong>Authorized JavaScript origins</strong> додайте адресу сайту (наприклад{' '}
                  <code>{window.location.origin}</code>) і скопіюйте{' '}
                  <strong>Client ID</strong> сюди.
                </li>
              </ol>
            </details>
          )}

          {statusMsg && <div className="sync-status ok">{statusMsg}</div>}
          {errorMsg && <div className="sync-status err">{errorMsg}</div>}

          {lastSync && (
            <p className="sync-meta">
              Остання синхронізація:{' '}
              {new Date(lastSync).toLocaleString('uk-UA', {
                day: '2-digit',
                month: 'short',
                hour: '2-digit',
                minute: '2-digit',
              })}
            </p>
          )}
        </div>

        <div className="modal-footer">
          {connected && (
            <button
              type="button"
              className="btn-secondary"
              onClick={handleDisconnect}
              disabled={isSyncing}
            >
              Вийти
            </button>
          )}
          <button
            type="button"
            className="btn-primary"
            onClick={() => void handleSync()}
            disabled={isSyncing}
          >
            <RefreshCw size={16} className={isSyncing ? 'spin' : ''} />
            <span>
              {isSyncing
                ? 'Синхронізую...'
                : connected
                  ? 'Синхронізувати зараз'
                  : 'Увійти та синхронізувати'}
            </span>
          </button>
        </div>
      </div>
    </div>
  )
}
