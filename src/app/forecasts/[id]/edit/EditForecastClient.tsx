'use client'

import React, { useState, useEffect } from 'react'
import { useRouter } from 'next/navigation'
import {
  Save,
  AlertCircle,
  CheckCircle2,
  Loader2,
  ChevronLeft,
  Lock,
  Unlock,
  Info,
  Plus,
  Trash2,
  LayoutList,
} from 'lucide-react'
import Link from 'next/link'
import { useTranslations, useLocale } from 'next-intl'
import { dateConflictText } from '@/lib/date-conflict-text'
import { Button } from '@/components/ui/Button'
import { DateTimeField } from '@/components/ui/DateTimeField'
import { PrimaryLink } from '@/components/ui/PrimaryLink'
import { createClientLogger } from '@/lib/client-logger'
import { toLocalDatetimeInput, formatDisplayDate } from '@/lib/utils/date'
import { isDeadlineDivergent } from '@/lib/utils/deadline-divergence'
import { extractDatesFromClaimText, findClaimTextDeadlineMismatch } from '@/lib/utils/extractDatesFromText'
import { EnglishCorrectionAdmin, followCorrection } from './EnglishCorrectionAdmin'

const log = createClientLogger('EditForecast')

interface PredictionOption {
  id: string
  text: string
  displayOrder: number
}

interface Prediction {
  id: string
  slug: string | null
  claimText: string
  detailsText: string | null
  resolutionRules: string | null
  resolveByDatetime: string
  /** LLM-parsed from claimText by the temporal classifier; null until classified
   *  or when the claim carries no deadline language. daatan#1234. */
  claimDeadline?: string | null
  status: string
  isPublic: boolean
  userId: string
  outcomeType: 'BINARY' | 'MULTIPLE_CHOICE' | 'NUMERIC_THRESHOLD'
  options: PredictionOption[]
  originalLanguage?: string | null
  original?: { claimText?: string; detailsText?: string; resolutionRules?: string }
  /** The author's text of a field whose English changed since without it (daatan#2486). */
  divergedOriginal?: { claimText?: string; resolutionRules?: string }
}

interface EditForm {
  claimText: string
  detailsText: string
  resolutionRules: string
  resolveByDatetime: string
  isPublic: boolean
  options: string[]
}

const EMPTY_FORM: EditForm = {
  claimText: '',
  detailsText: '',
  resolutionRules: '',
  resolveByDatetime: '',
  isPublic: true,
  options: [],
}

const sameValue = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

// RTL scripts whose edit fields need dir="rtl".
const RTL_LANGS = new Set(['he', 'ar', 'fa', 'ur'])

interface EditForecastClientProps {
  id: string
}

export default function EditForecastClient({ id }: EditForecastClientProps) {
  const router = useRouter()
  const locale = useLocale()
  const t = useTranslations('Forecasts')
  const f = useTranslations('forecast')
  const [prediction, setPrediction] = useState<Prediction | null>(null)
  const [isLoading, setIsLoading] = useState(true)
  const [isSaving, setIsSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saveSuccess, setSaveSuccess] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  // Non-null when the author edits in the forecast's original (non-English) language;
  // the English canonical is then re-derived server-side on save.
  const [editLang, setEditLang] = useState<string | null>(null)

  const [formData, setFormData] = useState<EditForm>(EMPTY_FORM)
  // What the server holds, in the form's shape. Save is active only while the form differs.
  const [savedForm, setSavedForm] = useState<EditForm>(EMPTY_FORM)
  const isDirty = !sameValue(formData, savedForm)

  useEffect(() => {
    async function fetchPrediction() {
      try {
        const response = await fetch(`/api/forecasts/${id}`)
        if (!response.ok) {
          if (response.status === 404) throw new Error(t('notFound'))
          if (response.status === 403) throw new Error('You do not have permission to edit this forecast')
          throw new Error('Failed to load forecast')
        }
        const data = await response.json()
        setPrediction(data)

        // For a non-English-authored forecast, edit the author's ORIGINAL-language text
        // (claimText/etc. are English-canonical). English is re-derived on save.
        const inOriginal = data.originalLanguage && data.originalLanguage !== 'en'
        setEditLang(inOriginal ? data.originalLanguage : null)
        const src = inOriginal && data.original ? data.original : data

        // Initialize form
        const resolveDate = new Date(data.resolveByDatetime)
        const loaded: EditForm = {
          claimText: src.claimText || data.claimText || '',
          detailsText: src.detailsText ?? data.detailsText ?? '',
          resolutionRules: src.resolutionRules ?? data.resolutionRules ?? '',
          resolveByDatetime: toLocalDatetimeInput(resolveDate),
          isPublic: data.isPublic !== false,
          options: data.options?.map((o: PredictionOption) => o.text) || [],
        }
        setFormData(loaded)
        setSavedForm(loaded)
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Something went wrong')
      } finally {
        setIsLoading(false)
      }
    }

    fetchPrediction()
  }, [id, t])

  const handleChange = <K extends keyof EditForm>(field: K, value: EditForm[K]) => {
    setFormData(prev => ({ ...prev, [field]: value }))
    setSaveSuccess(false)
    setSaveError(null)
  }

  // Live against the field being edited, not the last-saved value, so adjusting
  // Resolve By clears (or introduces) the warning immediately (daatan#1234).
  // A date written in the claim as edited beats the stored one, which was parsed from the
  // claim before the edit and stays old until the daily reclassification (daatan#2586).
  const parsedResolveBy = formData.resolveByDatetime ? new Date(formData.resolveByDatetime) : null
  const resolveByDate = parsedResolveBy && !Number.isNaN(parsedResolveBy.getTime()) ? parsedResolveBy : null
  const storedClaimDeadline = prediction?.claimDeadline ? new Date(prediction.claimDeadline) : null
  const claimDeadline = resolveByDate && extractDatesFromClaimText(formData.claimText).length > 0
    ? findClaimTextDeadlineMismatch(formData.claimText, resolveByDate)
    : storedClaimDeadline
  const divergesFromResolveBy = (date: Date | null) =>
    date !== null && resolveByDate !== null && isDeadlineDivergent(date, resolveByDate, new Date())
  const deadlineDivergent = divergesFromResolveBy(claimDeadline)
  const rulesDeadline = resolveByDate && findClaimTextDeadlineMismatch(formData.resolutionRules, resolveByDate)

  const handleOptionChange = (index: number, value: string) => {
    const newOptions = [...formData.options]
    newOptions[index] = value
    handleChange('options', newOptions)
  }

  const addOption = () => {
    if (formData.options.length < 10) {
      handleChange('options', [...formData.options, ''])
    }
  }

  const removeOption = (index: number) => {
    if (formData.options.length > 2) {
      const newOptions = formData.options.filter((_, i) => i !== index)
      handleChange('options', newOptions)
    }
  }

  const handleSave = async () => {
    if (!prediction) return
    const submitted = formData
    setIsSaving(true)
    setSaveError(null)
    setSaveSuccess(false)

    try {
      const { options, ...rest } = submitted
      // Only send options if MULTIPLE_CHOICE
      const payload = {
        ...rest,
        resolveByDatetime: new Date(submitted.resolveByDatetime).toISOString(),
        ...(prediction.outcomeType === 'MULTIPLE_CHOICE' ? { options } : {}),
      }

      const response = await fetch(`/api/forecasts/${prediction.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })

      if (!response.ok) {
        const errData = await response.json().catch(() => ({}))
        throw new Error(dateConflictText(errData, f, locale) || errData?.error || `${t('saveError')} (${response.status})`)
      }

      const updated = await response.json()
      // The save response has no originals. One that was diverged stays so until its field is rewritten.
      const keptOriginal = (field: 'claimText' | 'resolutionRules') =>
        submitted[field] === savedForm[field] ? prediction.divergedOriginal?.[field] : undefined
      setPrediction({
        ...updated,
        divergedOriginal: { claimText: keptOriginal('claimText'), resolutionRules: keptOriginal('resolutionRules') },
      })
      setSaveSuccess(true)

      // Update form with saved values. When editing in the original language, the
      // response carries the (re-derived) ENGLISH text — keep the author's original
      // wording in the fields instead of flipping them to English.
      const resolveDate = new Date(updated.resolveByDatetime)
      const saved: EditForm = {
        claimText: editLang ? submitted.claimText : (updated.claimText || ''),
        detailsText: editLang ? submitted.detailsText : (updated.detailsText || ''),
        resolutionRules: editLang ? submitted.resolutionRules : (updated.resolutionRules || ''),
        resolveByDatetime: toLocalDatetimeInput(resolveDate),
        isPublic: updated.isPublic !== false,
        options: updated.options?.map((o: PredictionOption) => o.text) || [],
      }
      setSavedForm(saved)
      // A field edited while the request was running is not saved yet: keep it as typed.
      setFormData(prev => {
        const kept = (Object.keys(saved) as (keyof EditForm)[]).filter(
          (key) => !sameValue(prev[key], submitted[key]),
        )
        return { ...saved, ...Object.fromEntries(kept.map((key) => [key, prev[key]])) }
      })
    } catch (err) {
      log.error({ err }, 'Error saving forecast')
      setSaveError(err instanceof Error ? err.message : t('saveError'))
    } finally {
      setIsSaving(false)
    }
  }

  if (isLoading) {
    return (
      <div className="flex items-center justify-center min-h-[50vh]">
        <Loader2 className="w-8 h-8 text-blue-500 animate-spin" />
      </div>
    )
  }

  if (error || !prediction) {
    return (
      <div className="p-4 sm:p-6 lg:p-8">
        <div className="text-center py-12">
          <AlertCircle className="w-12 h-12 text-red-400 mx-auto mb-4" />
          <h2 className="text-xl font-semibold text-white mb-2">
            {error || t('notFound')}
          </h2>
          <PrimaryLink href="/">
            {t('backToFeed')}
          </PrimaryLink>
        </div>
      </div>
    )
  }

  const isDraft = prediction.status === 'DRAFT'
  const isMultipleChoice = prediction.outcomeType === 'MULTIPLE_CHOICE'
  const textDir = editLang && RTL_LANGS.has(editLang) ? 'rtl' : undefined
  const justSaved = saveSuccess && !isDirty
  const divergedFields = [
    { label: t('claimLabel'), text: prediction.divergedOriginal?.claimText },
    { label: t('resolutionRulesLabel'), text: prediction.divergedOriginal?.resolutionRules },
  ].filter(({ text }) => !!text)

  return (
    <div className="p-4 sm:p-6 lg:p-8 max-w-3xl mx-auto">
      {/* Back Link */}
      <Link
        href={`/forecasts/${prediction.slug || prediction.id}`}
        className="inline-flex items-center gap-1 text-gray-500 hover:text-text-secondary mb-6"
      >
        <ChevronLeft className="w-4 h-4" />
        {t('backToForecast')}
      </Link>

      {/* Header */}
      <div className="mb-8">
        <h1 className="text-2xl sm:text-3xl font-bold text-white tracking-tight">
          {t('title')}
        </h1>
        <p className="text-sm text-gray-500 mt-1">
          Status: <span className="font-medium capitalize">{f(prediction.status.toLowerCase()).toLowerCase()}</span>
        </p>
      </div>

      {/* Original-language edit notice */}
      {editLang && (
        <div className="mb-6 flex items-start gap-2 rounded-xl border border-blue-500/30 bg-cobalt/10 px-4 py-3 text-sm text-blue-300">
          <Info className="w-4 h-4 mt-0.5 shrink-0" />
          <span>
            {t('editingInOriginal', {
              language: new Intl.DisplayNames([locale], { type: 'language' }).of(editLang) || editLang,
            })}
          </span>
        </div>
      )}

      {divergedFields.length > 0 && (
        <div className="mb-6 flex items-start gap-2 rounded-xl border border-amber-500/20 bg-amber-500/10 px-4 py-3 text-sm text-amber-300/90">
          <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
          <div className="min-w-0 space-y-2">
            <p>{t('originalDiverged')}</p>
            {divergedFields.map(({ label, text }) => (
              <div key={label}>
                <p className="font-medium">{label}</p>
                <p dir={textDir} className="whitespace-pre-wrap break-words text-white">{text}</p>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Form */}
      <div className="space-y-6">
        {/* Claim Text */}
        <div>
          <label htmlFor="claimText" className="block text-sm font-medium text-text-secondary mb-2">
            {t('claimLabel')} <span className="text-red-500">*</span>
          </label>
          <textarea
            id="claimText"
            dir={textDir}
            value={formData.claimText}
            onChange={(e) => handleChange('claimText', e.target.value)}
            rows={3}
            maxLength={500}
            className="w-full px-4 py-3 border border-navy-600 rounded-xl text-sm bg-navy-800 text-white placeholder:text-text-subtle focus:outline-hidden focus:ring-2 focus:ring-blue-500 focus:border-transparent resize-none"
            placeholder="What is the prediction?"
          />
          <p className="text-xs text-gray-400 mt-1 text-right">{formData.claimText.length}/500</p>
        </div>

        {/* Options Editor for Multiple Choice */}
        {isMultipleChoice && (
          <div className="bg-navy-900/30 border border-navy-600 rounded-2xl p-4 sm:p-6">
            <div className="flex items-center gap-2 mb-4">
              <LayoutList className="w-5 h-5 text-blue-500" />
              <h3 className="font-bold text-white">Options</h3>
            </div>
            
            <div className="space-y-3">
              {formData.options.map((option, index) => (
                <div key={index} className="flex gap-2">
                  <input
                    type="text"
                    value={option}
                    onChange={(e) => handleOptionChange(index, e.target.value)}
                    placeholder={`Option ${index + 1}`}
                    aria-label={`Option ${index + 1}`}
                    className="flex-1 px-4 py-2 bg-navy-800 text-white border border-navy-600 rounded-xl text-sm focus:outline-hidden focus:ring-2 focus:ring-blue-500"
                    maxLength={500}
                  />
                  {formData.options.length > 2 && (
                    <button
                      onClick={() => removeOption(index)}
                      className="p-2 text-gray-500 hover:text-red-500 transition-colors"
                      title="Remove option"
                    >
                      <Trash2 className="w-5 h-5" />
                    </button>
                  )}
                </div>
              ))}
              
              {formData.options.length < 10 && (
                <button
                  onClick={addOption}
                  className="flex items-center gap-2 text-sm font-medium text-blue-500 hover:text-blue-400 transition-colors mt-2"
                >
                  <Plus className="w-4 h-4" />
                  Add Option
                </button>
              )}
            </div>
          </div>
        )}

        {/* Details Text */}
        <div>
          <label htmlFor="detailsText" className="block text-sm font-medium text-text-secondary mb-2">
            {t('detailsLabel')}
          </label>
          <textarea
            id="detailsText"
            dir={textDir}
            value={formData.detailsText}
            onChange={(e) => handleChange('detailsText', e.target.value)}
            rows={5}
            className="w-full px-4 py-3 border border-navy-600 rounded-xl text-sm bg-navy-800 text-white placeholder:text-text-subtle focus:outline-hidden focus:ring-2 focus:ring-blue-500 focus:border-transparent"
            placeholder="Add more details, links, or context..."
          />
        </div>

        {/* Resolution Rules */}
        <div>
          <label htmlFor="resolutionRules" className="block text-sm font-medium text-text-secondary mb-2">
            {t('resolutionRulesLabel')}
          </label>
          <textarea
            id="resolutionRules"
            dir={textDir}
            value={formData.resolutionRules}
            onChange={(e) => handleChange('resolutionRules', e.target.value)}
            rows={3}
            className="w-full px-4 py-3 border border-navy-600 rounded-xl text-sm bg-navy-800 text-white placeholder:text-text-subtle focus:outline-hidden focus:ring-2 focus:ring-blue-500 focus:border-transparent"
            placeholder="How will this be resolved? Which sources will be used?"
          />
          {rulesDeadline && divergesFromResolveBy(rulesDeadline) && (
            <div className="mt-2 flex items-start gap-2 text-left text-xs text-amber-300/90 bg-amber-500/10 border border-amber-500/20 rounded-lg px-3 py-2">
              <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              <span>{f('rulesDeadlineWarning', { rulesDate: formatDisplayDate(rulesDeadline), resolveBy: formatDisplayDate(resolveByDate) })}</span>
            </div>
          )}
        </div>

        {/* Resolve By Date */}
        <div>
          <label htmlFor="resolveByDatetime" className="block text-sm font-medium text-text-secondary mb-2">
            {t('resolveByLabel')} <span className="text-red-500">*</span>
          </label>
          <DateTimeField
            id="resolveByDatetime"
            value={formData.resolveByDatetime}
            onChange={(value) => handleChange('resolveByDatetime', value)}
            defaultTime="23:59"
          />
          <p className="text-xs text-gray-400 mt-1 flex items-center gap-1">
            <Info className="w-3 h-3" />
            Predictions are usually resolved within 24 hours of this date.
          </p>
          {deadlineDivergent && claimDeadline && (
            <div className="mt-2 flex items-start gap-2 text-left text-xs text-amber-300/90 bg-amber-500/10 border border-amber-500/20 rounded-lg px-3 py-2">
              <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              <span>{f('deadlineDivergenceWarning', { claimDeadline: formatDisplayDate(claimDeadline) })}</span>
            </div>
          )}
        </div>

        {/* Visibility */}
        <div className="pt-2">
          <label className="block text-sm font-medium text-text-secondary mb-3">
            {t('visibilityLabel')}
          </label>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <button
              onClick={() => handleChange('isPublic', true)}
              className={`flex items-center gap-3 p-4 border rounded-xl transition-all ${
                formData.isPublic 
                  ? 'border-blue-500 bg-cobalt/10 ring-1 ring-blue-500' 
                  : 'border-navy-600 bg-navy-700 hover:border-gray-300'
              }`}
            >
              <div className={`p-2 rounded-lg ${formData.isPublic ? 'bg-blue-100 text-blue-600' : 'bg-navy-700 text-gray-500'}`}>
                <Unlock className="w-5 h-5" />
              </div>
              <div className="text-left">
                <div className="text-sm font-bold">{t('public')}</div>
                <div className="text-xs text-gray-500">{t('publicDesc')}</div>
              </div>
            </button>

            <button
              onClick={() => handleChange('isPublic', false)}
              className={`flex items-center gap-3 p-4 border rounded-xl transition-all ${
                !formData.isPublic 
                  ? 'border-blue-500 bg-cobalt/10 ring-1 ring-blue-500' 
                  : 'border-navy-600 bg-navy-700 hover:border-gray-300'
              }`}
            >
              <div className={`p-2 rounded-lg ${!formData.isPublic ? 'bg-blue-100 text-blue-600' : 'bg-navy-700 text-gray-500'}`}>
                <Lock className="w-5 h-5" />
              </div>
              <div className="text-left">
                <div className="text-sm font-bold">{t('unlisted')}</div>
                <div className="text-xs text-gray-500">{t('unlistedDesc')}</div>
              </div>
            </button>
          </div>
        </div>

        {/* Above the buttons: below them it falls off the screen. */}
        {saveError && (
          <div
            role="alert"
            className="bg-red-900/20 border border-red-800/40 text-red-400 px-4 py-3 rounded-xl flex items-center gap-2 animate-in fade-in slide-in-from-top-2"
          >
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span className="text-sm font-medium">{saveError}</span>
          </div>
        )}

        {/* Action Buttons */}
        <div className="pt-6 border-t border-navy-600 flex flex-col sm:flex-row gap-3">
          <Button
            variant={isDirty || isSaving ? 'primary' : 'secondary'}
            onClick={handleSave}
            loading={isSaving}
            disabled={isSaving || !isDirty || !formData.claimText || !formData.resolveByDatetime}
            className={`sm:flex-1 ${justSaved ? 'text-teal! opacity-100!' : ''}`}
            leftIcon={justSaved ? <CheckCircle2 className="w-4 h-4" /> : <Save className="w-4 h-4" />}
          >
            {t(justSaved ? 'saveDone' : 'saveChanges')}
          </Button>
          <Button
            variant="ghost"
            onClick={() => router.push(`/forecasts/${prediction.slug || prediction.id}`)}
            className="sm:flex-none"
          >
            {t('cancel')}
          </Button>
        </div>

        {/* The button shows this by itself; screen readers need it announced. */}
        <p role="status" className="sr-only">{justSaved ? t('saveSuccess') : ''}</p>
      </div>

      {editLang && (
        <EnglishCorrectionAdmin
          // A save of the form above re-derives the English: start again from it.
          key={`${prediction.claimText}|${prediction.detailsText}|${prediction.resolutionRules}`}
          predictionId={prediction.id}
          language={editLang}
          english={prediction}
          onSaved={(changes) => {
            const follow = (form: EditForm) => ({ ...form, ...followCorrection(form, prediction, changes) })
            setFormData(follow)
            setSavedForm(follow)
            setPrediction({ ...prediction, ...changes })
          }}
        />
      )}
    </div>
  )
}

