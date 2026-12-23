'use client';

import { useState, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { createTokenHarborAccountAction } from '@/lib/actions/tokenharbor';

/**
 * Диалог «Добавить аккаунт» TokenHarbor: почта, название (необязательно) и
 * API-ключ. Ключ вводится password-полем и после сохранения больше нигде не
 * показывается — в списке остаётся только подсказка `••••abcd`.
 */
export function TokenHarborFormDialog({ trigger }: { trigger: ReactNode }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState('');
  const [title, setTitle] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [saving, setSaving] = useState(false);

  function reset() {
    setEmail('');
    setTitle('');
    setApiKey('');
  }

  function changeOpen(next: boolean) {
    setOpen(next);
    if (!next) reset();
  }

  async function onSubmit() {
    if (!email.trim()) {
      toast.error('Укажите почту аккаунта');
      return;
    }
    if (!apiKey.trim()) {
      toast.error('Укажите API-ключ');
      return;
    }
    setSaving(true);
    try {
      const result = await createTokenHarborAccountAction({
        email: email.trim(),
        title: title.trim(),
        apiKey: apiKey.trim(),
      });
      if (!result.ok) {
        toast.error(result.error);
        return;
      }
      toast.success('Аккаунт TokenHarbor добавлен');
      setOpen(false);
      reset();
      router.refresh();
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Новый аккаунт TokenHarbor</DialogTitle>
          <DialogDescription>
            API-ключ хранится в зашифрованном виде и после сохранения больше не
            показывается — останется только подсказка из последних символов.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-1">
            <Label htmlFor="tokenharbor-email">Email аккаунта</Label>
            <Input
              id="tokenharbor-email"
              type="email"
              value={email}
              placeholder="you@example.com"
              autoComplete="off"
              onChange={(event) => setEmail(event.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor="tokenharbor-title">Название</Label>
            <Input
              id="tokenharbor-title"
              value={title}
              placeholder="Например: TokenHarbor — основной"
              autoComplete="off"
              onChange={(event) => setTitle(event.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor="tokenharbor-key">API-ключ</Label>
            <Input
              id="tokenharbor-key"
              type="password"
              value={apiKey}
              placeholder="thk_live_…"
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => setApiKey(event.target.value)}
            />
            <p className="text-xs text-muted-foreground">
              Обычно начинается с thk_live_…; после сохранения ключ больше не
              показывается.
            </p>
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => changeOpen(false)} disabled={saving}>
            Отмена
          </Button>
          <Button onClick={onSubmit} disabled={saving}>
            {saving ? 'Сохранение…' : 'Добавить'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
