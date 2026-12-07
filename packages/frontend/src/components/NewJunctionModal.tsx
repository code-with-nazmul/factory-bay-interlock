import { useState, type FormEvent } from 'react';
import { X } from 'lucide-react';

interface NewJunctionModalProps {
  open: boolean;
  submitting: boolean;
  onClose: () => void;
  onCreate: (input: { id: string; name: string; description?: string }) => Promise<void>;
}

export function NewJunctionModal({
  open,
  submitting,
  onClose,
  onCreate,
}: NewJunctionModalProps) {
  const [id, setId] = useState('junction-b');
  const [name, setName] = useState('Junction B');
  const [description, setDescription] = useState('Secondary Bay Corridor');

  if (!open) return null;

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    await onCreate({
      id: id.trim().toLowerCase(),
      name: name.trim(),
      description: description.trim() || undefined,
    });
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs">
      <div className="w-full max-w-md rounded-xl border border-slate-700 bg-slate-900 p-5 shadow-2xl">
        <div className="mb-4 flex items-center justify-between">
          <h3 className="text-base font-bold text-white">Create New Junction</h3>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3 text-xs">
          <label className="block text-slate-300">
            Junction ID (slug)
            <input
              required
              pattern="^[a-z0-9-]+$"
              value={id}
              onChange={(e) => setId(e.target.value)}
              placeholder="junction-b"
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
            />
          </label>

          <label className="block text-slate-300">
            Display Name
            <input
              required
              minLength={2}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Junction B"
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
            />
          </label>

          <label className="block text-slate-300">
            Corridor Description (optional)
            <input
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="East Loading Dock & Forklift Lane"
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
            />
          </label>

          <p className="text-[11px] text-slate-400">
            Inherits global safety timings (YELLOW 5s, ALL_RED 2s, MIN_GREEN 5s, MAX_GREEN 12s,
            ACK timeout 3s).
          </p>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-slate-700 px-3 py-2 font-semibold text-slate-300 hover:bg-slate-800"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="rounded-lg bg-emerald-600 px-4 py-2 font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
            >
              {submitting ? 'Creating...' : 'Create Junction'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
