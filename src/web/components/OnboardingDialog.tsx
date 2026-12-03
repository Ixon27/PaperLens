import { useState } from 'react';
import { api } from '../api';
import { THIS_COMPUTER } from '../labels';
import { Dialog, primaryBtnCls } from './Dialog';
import { useToast } from './Toast';

export function OnboardingDialog({ onDone }: { onDone(): void }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const toast = useToast();

  const acknowledge = () => api('/api/settings', { method: 'PUT', json: { onboardingDone: true } });
  const finish = async () => {
    setSaving(true);
    setError('');
    try {
      await acknowledge();
      onDone();
    } catch (failure) {
      setError((failure as Error).message);
      setSaving(false);
    }
  };
  const dismiss = () => {
    onDone();
    if (!error) void acknowledge().catch(() => toast('시작 안내를 확인했다는 기록을 저장하지 못했습니다', { tone: 'error' }));
  };

  return (
    <Dialog
      title="PaperLens 시작하기"
      dismissible={!saving}
      onClose={dismiss}
      footer={
        <button className={primaryBtnCls} data-dialog-autofocus disabled={saving} onClick={() => void finish()}>
          {saving ? '저장 중…' : '라이브러리 열기'}
        </button>
      }
    >
      <div className="space-y-3 leading-relaxed text-fg">
        <p>논문과 메모는 기본적으로 {THIS_COMPUTER}에 저장됩니다. 기기 간 동기화를 켜면 연결한 기기에도 저장됩니다.</p>
        <p>AI 기능을 사용할 때는 작업에 필요한 논문 내용이 선택한 AI 서비스로 전송됩니다. AI 연결 없이도 논문을 가져오고 읽을 수 있습니다.</p>
        <p className="text-fg-muted">AI 서비스, Obsidian, 저장 위치는 설정에서 확인할 수 있습니다.</p>
        {error && <p role="alert" className="text-danger">시작 안내를 확인했다는 기록을 저장하지 못했습니다. {error}</p>}
      </div>
    </Dialog>
  );
}
