import {
  Component,
  OnInit,
  ChangeDetectionStrategy,
  signal,
  inject,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ThemePreferencesService } from '../../../../core/services/theme-preferences.service';
import { DsIconComponent } from '../../../../shared/components/ds-icon/ds-icon.component';
import { WorkspaceHeaderComponent } from '../../../../shared/components/workspace-header/workspace-header.component';
import { RouterLink } from '@angular/router';
import { Api } from '../../../../core/api/api';
import { readAiSettingsApiAiSettingsGet } from '../../../../core/api/fn/ai-settings/read-ai-settings-api-ai-settings-get';
import { updateAiSettingsApiAiSettingsPut } from '../../../../core/api/fn/ai-settings/update-ai-settings-api-ai-settings-put';
import { AiSettingsResponse } from '../../../../core/api/models/ai-settings-response';
import { listLocalModelsApiAiSettingsLocalModelsGet } from '../../../../core/api/fn/ai-settings/list-local-models-api-ai-settings-local-models-get';
import { listRegoloModelsApiAiSettingsRegoloModelsGet } from '../../../../core/api/fn/ai-settings/list-regolo-models-api-ai-settings-regolo-models-get';
import { RegoloModel } from '../../../../core/api/models/regolo-model';

export interface ModelOption {
  id: string;
  label: string;
}

/**
 * Modelli dei provider online proposti nel menu a tendina. Solo modelli di testo
 * con un limite di richieste giornaliere sufficiente per email e documenti:
 * quelli da 20 richieste al giorno si esaurirebbero in pochi minuti.
 */
export const CLOUD_MODELS: Record<string, ModelOption[]> = {
  groq: [
    { id: 'llama-3.3-70b-versatile', label: 'Llama 3.3 70B · llama-3.3-70b-versatile' },
    { id: 'openai/gpt-oss-120b', label: 'GPT OSS 120B · openai/gpt-oss-120b' },
    { id: 'openai/gpt-oss-20b', label: 'GPT OSS 20B · openai/gpt-oss-20b' },
    { id: 'llama-3.1-8b-instant', label: 'Llama 3.1 8B (veloce) · llama-3.1-8b-instant' },
  ],
  google: [
    { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite · 500 richieste/giorno' },
    { id: 'gemini-3.1-flash-lite', label: 'Gemini 3.1 Flash Lite · 500 richieste/giorno' },
    { id: 'gemma-4-31b-it', label: 'Gemma 4 31B · 14.400 richieste/giorno, max 16K token/min' },
    { id: 'gemma-4-26b-a4b-it', label: 'Gemma 4 26B · 14.400 richieste/giorno, max 16K token/min' },
  ],
};

export type AgentId = 'classifier' | 'responder';

export interface LocalModelsState {
  status: 'idle' | 'loading' | 'ok' | 'error';
  models: string[];
  error: string;
  url: string;
}

export interface RegoloModelsState {
  status: 'idle' | 'loading' | 'ok' | 'error';
  models: RegoloModel[];
  error: string;
}

type AgentConfig = ModelSettingsComponent['agents'][number];

const IDLE_LOCAL: LocalModelsState = { status: 'idle', models: [], error: '', url: '' };

/** Provider con la lista dei modelli letta dal backend invece che fissa nel codice. */
const LISTED_PROVIDERS = ['local', 'regolo'];

export function regoloLabel(model: RegoloModel): string {
  const tokens = model.max_input_tokens;
  return tokens ? `${model.id} · ${Math.round(tokens / 1000)}K token di contesto` : model.id;
}

@Component({
  selector: 'app-model-settings',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    DsIconComponent,
    WorkspaceHeaderComponent,
    RouterLink,
  ],
  templateUrl: './model-settings.component.html',
  styleUrls: ['./model-settings.component.css', './model-settings-ai.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ModelSettingsComponent implements OnInit {
  private api = inject(Api);
  readonly theme = inject(ThemePreferencesService);
  readonly tab = signal<'appearance' | 'ai'>('appearance');
  readonly agents = [
    {
      id: 'classifier',
      title: 'Agente Classificatore',
      subtitle: 'Triage & categorizzazione',
      description:
        'Riconosce l’argomento delle email e le associa alla tassonomia.',
      icon: 'tag',
      provider: 'classifier_provider',
      model: 'classifier_model',
      url: 'classifier_base_url',
    },
    {
      id: 'responder',
      title: 'Agente Risponditore',
      subtitle: 'RAG & generazione bozze',
      description:
        'Prepara risposte contestualizzate a partire dalle fonti documentali.',
      icon: 'mail',
      provider: 'responder_provider',
      model: 'responder_model',
      url: 'responder_base_url',
    },
  ] as const;

  readonly localModels = signal<Record<AgentId, LocalModelsState>>({
    classifier: IDLE_LOCAL,
    responder: IDLE_LOCAL,
  });

  /** Modelli chat di Regolo.ai per la chiave del server: una sola lista per entrambi gli agenti. */
  readonly regolo = signal<RegoloModelsState>({ status: 'idle', models: [], error: '' });

  /** Server locale o Regolo.ai: l'admin preferisce scrivere il nome del modello invece di sceglierlo dalla lista. */
  readonly manualModel = signal<Record<AgentId, boolean>>({
    classifier: false,
    responder: false,
  });

  loading = signal<boolean>(true);
  saving = signal<boolean>(false);
  saved = signal<boolean>(false);
  error = signal<string | null>(null);

  form = {
    classifier_provider: '',
    classifier_model: '',
    classifier_base_url: '' as string | null,
    responder_provider: '',
    responder_model: '',
    responder_base_url: '' as string | null,
  };

  providers = [
    { value: 'groq', label: 'Groq (online)' },
    { value: 'google', label: 'Google Gemini (online)' },
    { value: 'regolo', label: 'Regolo.ai (online)' },
    { value: 'local', label: 'OpenAI-compatible / Server locale' },
  ];

  ngOnInit() {
    this.load();
  }

  async load() {
    this.loading.set(true);
    this.error.set(null);
    try {
      const data: AiSettingsResponse = await this.api.invoke(
        readAiSettingsApiAiSettingsGet,
        {},
      );
      this.form = {
        classifier_provider: data.classifier_provider,
        classifier_model: data.classifier_model,
        classifier_base_url: data.classifier_base_url ?? '',
        responder_provider: data.responder_provider,
        responder_model: data.responder_model,
        responder_base_url: data.responder_base_url ?? '',
      };
      for (const agent of this.agents) {
        if (this.form[agent.provider] === 'local' && this.form[agent.url]?.trim()) {
          void this.loadLocalModels(agent);
        }
      }
      if (this.agents.some((agent) => this.form[agent.provider] === 'regolo')) {
        void this.loadRegoloModels();
      }
    } catch (e) {
      console.error(e);
      this.error.set('Impossibile caricare la configurazione dei modelli.');
    } finally {
      this.loading.set(false);
    }
  }

  localState(agent: { id: AgentId }): LocalModelsState {
    return this.localModels()[agent.id];
  }

  /** Opzioni del menu: il modello salvato resta sempre selezionabile, anche se non è in lista. */
  modelOptions(agent: AgentConfig): ModelOption[] {
    const provider = this.form[agent.provider];
    const current = this.form[agent.model]?.trim();
    const options =
      provider === 'local'
        ? this.localState(agent).models.map((id) => ({ id, label: id }))
        : provider === 'regolo'
          ? this.regolo().models.map((model) => ({ id: model.id, label: regoloLabel(model) }))
          : CLOUD_MODELS[provider] ?? [];
    if (current && !options.some((option) => option.id === current)) {
      return [{ id: current, label: `${current} (attuale)` }, ...options];
    }
    return options;
  }

  /** Il provider ha una lista di modelli letta dal backend (server locale o Regolo.ai). */
  hasListedModels(agent: AgentConfig): boolean {
    return LISTED_PROVIDERS.includes(this.form[agent.provider]);
  }

  /** Stato della lista per il provider dell'agente (server locale o Regolo.ai). */
  listStatus(agent: AgentConfig): 'idle' | 'loading' | 'ok' | 'error' {
    return this.form[agent.provider] === 'regolo' ? this.regolo().status : this.localState(agent).status;
  }

  /** Campo libero se la lista non è disponibile o se l'admin preferisce scrivere il nome. */
  useManualModel(agent: AgentConfig): boolean {
    if (this.hasListedModels(agent)) {
      return this.manualModel()[agent.id] || this.listStatus(agent) === 'error';
    }
    return !CLOUD_MODELS[this.form[agent.provider]];
  }

  /** Descrizione del modello Regolo.ai selezionato, se il catalogo la fornisce. */
  regoloDescription(agent: AgentConfig): string {
    const current = this.form[agent.model]?.trim();
    return this.regolo().models.find((model) => model.id === current)?.description ?? '';
  }

  refreshModels(agent: AgentConfig): void {
    if (this.form[agent.provider] === 'regolo') void this.loadRegoloModels(true);
    else void this.loadLocalModels(agent);
  }

  setManualModel(agent: AgentConfig, manual: boolean): void {
    this.manualModel.update((all) => ({ ...all, [agent.id]: manual }));
    const models =
      this.form[agent.provider] === 'regolo'
        ? this.regolo().models.map((model) => model.id)
        : this.localState(agent).models;
    // Tornando alla lista con un nome vuoto, si propone il primo modello disponibile.
    if (!manual && !this.form[agent.model]?.trim() && models.length) {
      this.form[agent.model] = models[0];
    }
  }

  onProviderChange(agent: AgentConfig, provider: string): void {
    if (provider === 'regolo' && this.form[agent.provider] !== 'regolo') {
      this.form[agent.model] = '';
    }
    this.form[agent.provider] = provider;
    const cloud = CLOUD_MODELS[provider];
    if (cloud && !cloud.some((option) => option.id === this.form[agent.model])) {
      this.form[agent.model] = cloud[0].id;
    }
    if (provider === 'local') void this.loadLocalModels(agent);
    if (provider === 'regolo') {
      if (this.regolo().status === 'ok') this.pickFirstRegoloModel(agent);
      else void this.loadRegoloModels();
    }
  }

  async loadRegoloModels(refresh = false): Promise<void> {
    if (this.regolo().status === 'loading') return;
    this.regolo.update((state) => ({ ...state, status: 'loading', error: '' }));
    try {
      const result = await this.api.invoke(
        listRegoloModelsApiAiSettingsRegoloModelsGet,
        refresh ? { refresh: true } : {},
      );
      this.regolo.set({ status: 'ok', models: result.models, error: '' });
      for (const agent of this.agents) {
        if (this.form[agent.provider] === 'regolo') this.pickFirstRegoloModel(agent);
      }
    } catch (e: any) {
      const detail = typeof e?.error?.detail === 'string' ? e.error.detail : '';
      this.regolo.set({
        status: 'error',
        models: [],
        error:
          e?.status === 403
            ? 'Solo un amministratore può leggere la lista dei modelli.'
            : e?.status === 503
              ? detail || 'La chiave Regolo.ai non è configurata nel backend.'
              : `Impossibile leggere i modelli da Regolo.ai${detail ? ` (${detail})` : ''}.`,
      });
    }
  }

  /** Con il nome vuoto propone il primo modello chat disponibile su Regolo.ai. */
  private pickFirstRegoloModel(agent: AgentConfig): void {
    const models = this.regolo().models;
    if (!this.form[agent.model]?.trim() && models.length) {
      this.form[agent.model] = models[0].id;
    }
  }

  onUrlCommitted(agent: AgentConfig): void {
    const url = this.form[agent.url]?.trim() ?? '';
    const state = this.localState(agent);
    if (state.status === 'loading' || (url && url === state.url && state.status === 'ok')) return;
    void this.loadLocalModels(agent);
  }

  async loadLocalModels(agent: AgentConfig): Promise<void> {
    const url = this.form[agent.url]?.trim() ?? '';
    if (!url) {
      this.setLocal(agent.id, {
        status: 'error',
        models: [],
        url: '',
        error: "Inserisci l'URL del server per vedere i modelli disponibili.",
      });
      return;
    }
    this.setLocal(agent.id, { ...this.localState(agent), status: 'loading', error: '', url });
    try {
      const result = await this.api.invoke(listLocalModelsApiAiSettingsLocalModelsGet, {
        base_url: url,
      });
      if ((this.form[agent.url]?.trim() ?? '') !== url) return; // l'URL è cambiato nel frattempo
      this.setLocal(agent.id, { status: 'ok', models: result.models, error: '', url });
      if (
        this.form[agent.provider] === 'local' &&
        !this.form[agent.model]?.trim() &&
        result.models.length
      ) {
        this.form[agent.model] = result.models[0];
      }
    } catch (e: any) {
      if ((this.form[agent.url]?.trim() ?? '') !== url) return;
      const detail = typeof e?.error?.detail === 'string' ? e.error.detail : '';
      this.setLocal(agent.id, {
        status: 'error',
        models: [],
        url,
        error:
          e?.status === 403
            ? 'Solo un amministratore può leggere la lista dei modelli.'
            : `Il server ${url} non risponde dal backend${detail ? ` (${detail})` : ''}.`,
      });
    }
  }

  private setLocal(id: AgentId, state: LocalModelsState): void {
    this.localModels.update((all) => ({ ...all, [id]: state }));
  }

  async save() {
    const classifierModel = this.form.classifier_model.trim();
    const responderModel = this.form.responder_model.trim();
    if (this.saving() || !classifierModel || !responderModel) return;
    this.saving.set(true);
    this.saved.set(false);
    this.error.set(null);
    try {
      const payload = {
        ...this.form,
        classifier_model: classifierModel,
        responder_model: responderModel,
        classifier_base_url:
          this.form.classifier_provider === 'regolo' ? null : this.form.classifier_base_url?.trim() || null,
        responder_base_url:
          this.form.responder_provider === 'regolo' ? null : this.form.responder_base_url?.trim() || null,
      };
      await this.api.invoke(updateAiSettingsApiAiSettingsPut, {
        body: payload,
      });
      this.saved.set(true);
      setTimeout(() => this.saved.set(false), 3000);
    } catch (e) {
      console.error(e);
      this.error.set('Salvataggio non riuscito. Controlla i valori inseriti.');
    } finally {
      this.saving.set(false);
    }
  }
}
