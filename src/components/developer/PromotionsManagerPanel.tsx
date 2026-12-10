import React, { useCallback, useEffect, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  AlertCircle,
  CheckCircle2,
  Database,
  Eye,
  EyeOff,
  Plus,
  RefreshCw,
  Save,
  Smartphone,
  Trash2,
} from 'lucide-react';
import { AppPromotion, DEFAULT_APP_PROMOTIONS } from '../../config/appPromotions';
import { AppPromotionsService } from '../../services/appPromotions';
import { assertActiveAdminSession } from '../../services/adminAuth';

interface PromotionsManagerPanelProps {
  adminClient: SupabaseClient | null;
  onUnauthorized: () => void | Promise<void>;
}

const createEmptyPromotion = (nextOrder: number): AppPromotion => ({
  id: '',
  appName: '',
  tagline: '',
  description: '',
  imageUrl: './images/promos/omnidrop.jpg',
  downloadUrl: '',
  buttonText: '',
  enabled: true,
  displayOrder: nextOrder,
  versionName: '1.0.0',
  versionCode: 1,
  expectedSizeBytes: 0,
  categoryLabel: 'Featured App',
  packageId: '',
});

export const PromotionsManagerPanel: React.FC<PromotionsManagerPanelProps> = ({
  adminClient,
  onUnauthorized,
}) => {
  const [promotions, setPromotions] = useState<AppPromotion[]>(DEFAULT_APP_PROMOTIONS);
  const [tableMissing, setTableMissing] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [statusMessage, setStatusMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const [editing, setEditing] = useState<AppPromotion | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  const loadPromotions = useCallback(async () => {
    if (!adminClient) return;
    setIsLoading(true);
    try {
      const res = await AppPromotionsService.listAdminPromotions(adminClient);
      setPromotions(res.promotions);
      setTableMissing(res.tableMissing);
      if (res.error) {
        setStatusMessage({ type: 'error', text: res.error });
      }
    } finally {
      setIsLoading(false);
    }
  }, [adminClient]);

  useEffect(() => {
    loadPromotions();
  }, [loadPromotions]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adminClient || !editing) return;
    if (!editing.id.trim() || !editing.appName.trim() || !editing.downloadUrl.trim()) {
      setStatusMessage({
        type: 'error',
        text: 'ID, App Name, and APK Download URL are required.',
      });
      return;
    }

    try {
      const parsed = new URL(editing.downloadUrl.trim());
      if (parsed.protocol !== 'https:') {
        setStatusMessage({ type: 'error', text: 'Download URL must use https://' });
        return;
      }
    } catch {
      setStatusMessage({ type: 'error', text: 'Please enter a valid https:// Download URL.' });
      return;
    }

    const authCheck = await assertActiveAdminSession(adminClient);
    if (!authCheck.ok) {
      await onUnauthorized();
      return;
    }

    setIsSaving(true);
    setStatusMessage(null);
    const res = await AppPromotionsService.upsertAdminPromotion(adminClient, editing);
    setIsSaving(false);

    if (!res.ok) {
      setStatusMessage({ type: 'error', text: res.error || 'Failed to save promotion.' });
      return;
    }

    setStatusMessage({ type: 'success', text: `Saved promotion "${editing.appName}".` });
    setEditing(null);
    await loadPromotions();
  };

  const handleToggleEnabled = async (promo: AppPromotion) => {
    if (!adminClient) return;
    const authCheck = await assertActiveAdminSession(adminClient);
    if (!authCheck.ok) {
      await onUnauthorized();
      return;
    }

    const res = await AppPromotionsService.upsertAdminPromotion(adminClient, {
      ...promo,
      enabled: !promo.enabled,
    });
    if (!res.ok) {
      setStatusMessage({ type: 'error', text: res.error || 'Failed to toggle visibility.' });
      return;
    }
    setStatusMessage({
      type: 'success',
      text: `${promo.appName} is now ${!promo.enabled ? 'enabled' : 'disabled'}.`,
    });
    await loadPromotions();
  };

  const handleDelete = async (promo: AppPromotion) => {
    if (!adminClient) return;
    const authCheck = await assertActiveAdminSession(adminClient);
    if (!authCheck.ok) {
      await onUnauthorized();
      return;
    }

    const res = await AppPromotionsService.deleteAdminPromotion(adminClient, promo.id);
    if (!res.ok) {
      setStatusMessage({ type: 'error', text: res.error || 'Failed to delete promotion.' });
      return;
    }
    setStatusMessage({ type: 'success', text: `Deleted promotion "${promo.appName}".` });
    await loadPromotions();
  };

  return (
    <div className="space-y-6 max-w-5xl mx-auto">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-lg font-bold text-white tracking-tight flex items-center gap-2">
            <Smartphone className="w-5 h-5 text-cyan-400 shrink-0" />
            <span>App Promotions Carousel</span>
          </h3>
          <p className="text-xs text-slate-400 mt-0.5">
            Manage promoted apps on the Home screen separately from JTEC MUSIC updates.
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            onClick={loadPromotions}
            disabled={isLoading}
            className="min-h-[40px] px-3.5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-700/80 text-slate-200 text-xs font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin text-cyan-400' : ''}`} />
            <span>Refresh</span>
          </button>

          {!tableMissing && (
            <button
              type="button"
              onClick={() => setEditing(createEmptyPromotion(promotions.length + 1))}
              className="min-h-[40px] px-4 py-2 rounded-xl bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-bold text-xs flex items-center gap-1.5 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add Promotion</span>
            </button>
          )}
        </div>
      </div>

      {tableMissing && (
        <div className="p-4 rounded-2xl bg-amber-950/35 border border-amber-500/35 text-xs text-amber-200 space-y-2">
          <div className="flex items-center gap-2 font-bold text-amber-300">
            <Database className="w-4 h-4 shrink-0" />
            <span>Built-in Config Mode (Supabase table app_promotions not created yet)</span>
          </div>
          <p className="leading-relaxed text-slate-300">
            The carousel is currently using the built-in config in <code className="text-cyan-300">src/config/appPromotions.ts</code>. To enable live edits here without rebuilding the app, run <code className="text-cyan-300">supabase/migrations/003_app_promotions.sql</code> in your Supabase SQL Editor.
          </p>
        </div>
      )}

      {statusMessage && (
        <div
          className={`p-3.5 rounded-xl border text-xs flex items-center gap-2 ${
            statusMessage.type === 'success'
              ? 'bg-emerald-950/50 border-emerald-500/35 text-emerald-200'
              : 'bg-rose-950/50 border-rose-500/35 text-rose-200'
          }`}
        >
          {statusMessage.type === 'success' ? (
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
          ) : (
            <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
          )}
          <span>{statusMessage.text}</span>
        </div>
      )}

      {editing && (
        <form
          onSubmit={handleSave}
          className="rounded-2xl border border-cyan-500/35 bg-slate-900/95 p-4 sm:p-6 space-y-4"
        >
          <div className="flex items-center justify-between gap-2 pb-2 border-b border-slate-800">
            <h4 className="text-sm font-bold text-white">
              {promotions.some((p) => p.id === editing.id)
                ? `Edit Promotion (${editing.appName})`
                : 'New App Promotion'}
            </h4>
            <button
              type="button"
              onClick={() => setEditing(null)}
              className="text-xs text-slate-400 hover:text-white cursor-pointer"
            >
              Cancel
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
            <label className="space-y-1">
              <span className="text-slate-300 font-semibold block">Slug ID (unique)</span>
              <input
                type="text"
                value={editing.id}
                onChange={(e) =>
                  setEditing({
                    ...editing,
                    id: e.target.value.toLowerCase().replace(/[^a-z0-9-_]/g, ''),
                  })
                }
                placeholder="e.g. omnidrop"
                required
                className="w-full min-h-[40px] px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-white font-mono focus:border-cyan-400 focus:outline-none"
              />
            </label>

            <label className="space-y-1">
              <span className="text-slate-300 font-semibold block">App Name</span>
              <input
                type="text"
                value={editing.appName}
                onChange={(e) => setEditing({ ...editing, appName: e.target.value })}
                placeholder="OmniDrop"
                required
                className="w-full min-h-[40px] px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-white focus:border-cyan-400 focus:outline-none"
              />
            </label>

            <label className="space-y-1">
              <span className="text-slate-300 font-semibold block">Tagline</span>
              <input
                type="text"
                value={editing.tagline || ''}
                onChange={(e) => setEditing({ ...editing, tagline: e.target.value })}
                placeholder="Video & Media Downloader"
                className="w-full min-h-[40px] px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-white focus:border-cyan-400 focus:outline-none"
              />
            </label>

            <label className="space-y-1">
              <span className="text-slate-300 font-semibold block">CTA Button Label</span>
              <input
                type="text"
                value={editing.buttonText || ''}
                onChange={(e) => setEditing({ ...editing, buttonText: e.target.value })}
                placeholder="Install OmniDrop"
                className="w-full min-h-[40px] px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-white focus:border-cyan-400 focus:outline-none"
              />
            </label>

            <label className="space-y-1 sm:col-span-2">
              <span className="text-slate-300 font-semibold block">APK Download URL (https://)</span>
              <input
                type="url"
                value={editing.downloadUrl}
                onChange={(e) => setEditing({ ...editing, downloadUrl: e.target.value })}
                placeholder="https://github.com/.../App.apk"
                required
                className="w-full min-h-[40px] px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-cyan-300 font-mono focus:border-cyan-400 focus:outline-none"
              />
            </label>

            <label className="space-y-1 sm:col-span-2">
              <span className="text-slate-300 font-semibold block">Artwork / Image URL</span>
              <input
                type="text"
                value={editing.imageUrl}
                onChange={(e) => setEditing({ ...editing, imageUrl: e.target.value })}
                placeholder="./images/promos/omnidrop.jpg"
                required
                className="w-full min-h-[40px] px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-slate-200 font-mono focus:border-cyan-400 focus:outline-none"
              />
            </label>

            <label className="space-y-1 sm:col-span-2">
              <span className="text-slate-300 font-semibold block">Description</span>
              <textarea
                rows={2}
                value={editing.description}
                onChange={(e) => setEditing({ ...editing, description: e.target.value })}
                placeholder="Short overview shown on the carousel card..."
                className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-white focus:border-cyan-400 focus:outline-none"
              />
            </label>

            <label className="space-y-1">
              <span className="text-slate-300 font-semibold block">Display Order</span>
              <input
                type="number"
                value={editing.displayOrder}
                onChange={(e) =>
                  setEditing({ ...editing, displayOrder: parseInt(e.target.value, 10) || 1 })
                }
                className="w-full min-h-[40px] px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-white font-mono focus:border-cyan-400 focus:outline-none"
              />
            </label>

            <label className="space-y-1">
              <span className="text-slate-300 font-semibold block">Version Code (APK filename)</span>
              <input
                type="number"
                value={editing.versionCode ?? 1}
                onChange={(e) =>
                  setEditing({ ...editing, versionCode: parseInt(e.target.value, 10) || 1 })
                }
                className="w-full min-h-[40px] px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-white font-mono focus:border-cyan-400 focus:outline-none"
              />
            </label>
          </div>

          <label className="inline-flex items-center gap-2 text-xs text-slate-200 cursor-pointer">
            <input
              type="checkbox"
              checked={editing.enabled}
              onChange={(e) => setEditing({ ...editing, enabled: e.target.checked })}
              className="rounded border-slate-700 bg-slate-950 text-cyan-500"
            />
            <span>Show in Home Screen Carousel (Enabled)</span>
          </label>

          <div className="flex items-center justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setEditing(null)}
              className="min-h-[40px] px-4 py-2 rounded-xl bg-slate-900 border border-slate-700 text-slate-300 text-xs font-semibold cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isSaving}
              className="min-h-[40px] px-4 py-2 rounded-xl bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-bold text-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <Save className="w-3.5 h-3.5" />
              <span>{isSaving ? 'Saving...' : 'Save Promotion'}</span>
            </button>
          </div>
        </form>
      )}

      {/* List of Promotions */}
      <div className="space-y-3">
        {promotions.map((promo) => (
          <div
            key={promo.id}
            className="p-4 rounded-2xl border border-slate-800 bg-slate-900/90 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
          >
            <div className="flex items-center gap-3.5 min-w-0">
              <img
                src={promo.imageUrl}
                alt={promo.appName}
                className="w-14 h-14 rounded-xl object-cover bg-slate-950 border border-white/10 shrink-0"
              />
              <div className="min-w-0 space-y-0.5">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-sm font-bold text-white">{promo.appName}</span>
                  <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-slate-950 border border-slate-800 text-slate-300">
                    #{promo.displayOrder} · {promo.id}
                  </span>
                  <span
                    className={`text-[10px] font-bold px-2 py-0.5 rounded border ${
                      promo.enabled
                        ? 'bg-emerald-500/15 border-emerald-500/35 text-emerald-300'
                        : 'bg-slate-800 border-slate-700 text-slate-400'
                    }`}
                  >
                    {promo.enabled ? 'Visible' : 'Hidden'}
                  </span>
                </div>
                <p className="text-xs text-slate-300 truncate">{promo.description}</p>
                <p className="text-[11px] font-mono text-cyan-300/80 truncate">{promo.downloadUrl}</p>
              </div>
            </div>

            {!tableMissing && (
              <div className="flex items-center gap-2 shrink-0 flex-wrap">
                <button
                  type="button"
                  onClick={() => handleToggleEnabled(promo)}
                  className="min-h-[38px] px-3 py-1.5 rounded-xl bg-slate-950 hover:bg-slate-800 border border-slate-700 text-xs font-semibold text-slate-200 flex items-center gap-1.5 cursor-pointer"
                >
                  {promo.enabled ? (
                    <>
                      <EyeOff className="w-3.5 h-3.5 text-amber-300" />
                      <span>Disable</span>
                    </>
                  ) : (
                    <>
                      <Eye className="w-3.5 h-3.5 text-emerald-300" />
                      <span>Enable</span>
                    </>
                  )}
                </button>

                <button
                  type="button"
                  onClick={() => setEditing(promo)}
                  className="min-h-[38px] px-3 py-1.5 rounded-xl bg-slate-950 hover:bg-slate-800 border border-slate-700 text-xs font-semibold text-cyan-300 cursor-pointer"
                >
                  Edit
                </button>

                <button
                  type="button"
                  onClick={() => handleDelete(promo)}
                  className="min-h-[38px] px-3 py-1.5 rounded-xl bg-rose-950/50 hover:bg-rose-900/60 border border-rose-500/35 text-xs font-semibold text-rose-200 flex items-center gap-1 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Delete</span>
                </button>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
};
