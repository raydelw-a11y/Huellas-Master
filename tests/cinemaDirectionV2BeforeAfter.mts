// Prueba de antes y después (solo lectura): calcula, para cada documental de una copia de datos, lo que devuelven
// las funciones tocadas por CINEMA_DIRECTION_V2 y lo guarda en un JSON. Se corre sobre la base y sobre el cambio
// para comprobar paridad exacta con el interruptor V2 apagado.
// Uso: DATOS=<copia-documentaries.json> [SIN_CLIPS=1] npx tsx tests/cinemaDirectionV2BeforeAfter.mts <raíz del repo> <salida.json>
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const [root, outFile] = process.argv.slice(2);

async function main() {
  if (!root || !outFile || !process.env.DATOS) {
    throw new Error('Uso: DATOS=<copia.json> npx tsx tests/cinemaDirectionV2BeforeAfter.mts <raíz> <salida.json>');
  }
  // Reloj y azar fijos: los ids generados salen idénticos entre las dos corridas
  let tick = 1798000000000;
  Date.now = () => tick++;
  let seed = 12345;
  Math.random = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const SOLO = (process.env.SOLO || '').split('|').filter(Boolean);
  const { register } = await import('node:module');
  const { pathToFileURL } = await import('node:url');
  register(pathToFileURL(path.join(root, 'tests/sync/assetStubHooks.mjs')));
  const sp: any = await import(path.join(root, 'src/utils/smartParsers.ts'));
  const cs: any = await import(path.join(root, 'src/utils/cloudSync.ts'));
  const sc: any = await import(path.join(root, 'src/utils/shotCatalogue.ts'));
  const docs: any[] = JSON.parse(fs.readFileSync(process.env.DATOS, 'utf8'));
  const out: Record<string, string> = {};
  const put = (k: string, v: any) => {
    out[k] = typeof v === 'string' ? v : JSON.stringify(v);
  };
  const tryPut = (k: string, f: () => any) => {
    try {
      put(k, f());
    } catch (e: any) {
      put(k, 'ERROR: ' + String(e?.message || e).slice(0, 200));
    }
  };
  for (const d of docs) {
    const id = String(d.title || d.id).slice(0, 40);
    if (SOLO.length && !SOLO.some((t) => id.includes(t))) continue;
    const refs = d.references || [];
    const { clip1Sec, standardClipSec } = sp.getStage1ClipDurations(d);
    for (let n = 1; n <= 14; n++) tryPut(`${id} | etapa ${n}`, () => cs.buildStagePromptText(n, d));
    if ((d.clips || []).length > 50) {
      tryPut(`${id} | etapa 8 desde 51`, () =>
        cs.buildStagePromptText(8, d, undefined, { stage8StartClip: 51 })
      );
    }
    tryPut(`${id} | etapa 6 con instrucción`, () => cs.buildStagePromptText(6, d, 'x'));
    const raw = d.rawClipsText || '';
    const normalizedRaw = raw.trim() ? sp.ensureOperationalHeaderInRawClips(raw, d.operationalHeader) : '';
    let synced: any[] = [];
    tryPut(`${id} | sincronizar clips`, () => {
      synced = sp.syncAndAuditProductionClips({
        rawVoiceoverWithPauses: d.voiceoverScript || '',
        timelineText: d.timelineFormattedText || '',
        rawClipsText: normalizedRaw,
        existingClips: d.clips || [],
        clip1Duration: clip1Sec,
        clipDuration: standardClipSec,
        clip1SyncMode: d.clip1SyncMode || 'VOZ_EN_CLIP_2',
        topic: d.topic || d.title || '',
        historicalTime: d.historicalTime || '',
        historicalLocation: d.historicalLocation || '',
        references: refs,
        includeNarrationInClip: d.promptConfig?.VOZ_NARRATIVA_EN_CLIPS !== 'EXCLUIR',
      });
      return synced.map((c: any) => ({ ...c }));
    });
    tryPut(`${id} | reconstruir texto tras sincronizar`, () =>
      sp.safeRebuildRawClipsText({
        clips: synced,
        previousRawText: normalizedRaw || raw,
        operationalHeader: d.operationalHeader,
        engineMode: d.flowVideoEngine || 'HYBRID_PEOPLE_OMNI_REST_LOWER',
        clip1Sec,
        standardClipSec,
        references: refs,
      })
    );
    tryPut(`${id} | leer clips del texto`, () =>
      sp.parseClipsFromRawText(raw, d.clips || [], clip1Sec, standardClipSec, refs)
    );
    tryPut(`${id} | texto de clips con cabecera`, () =>
      sp.buildRawClipsTextWithHeader(
        d.clips || [],
        d.operationalHeader,
        d.flowVideoEngine || 'HYBRID_PEOPLE_OMNI_REST_LOWER',
        clip1Sec,
        standardClipSec,
        refs
      )
    );
    tryPut(`${id} | leer referencias`, () => sp.parseReferencesFromRawText(d.rawReferencePrompts || ''));
    tryPut(`${id} | contar bloques`, () => sp.countAuthoredBlocksInRawText(raw));
    tryPut(`${id} | etiquetas del plan`, () => sc.extractShotPlanTags(raw));
    let prevTags: any = null;
    try {
      prevTags = JSON.parse(String(d.promptConfig?.SHOT_PLAN_TAGS_JSON || 'null'));
    } catch {}
    tryPut(`${id} | auditoría etapa 6`, () =>
      sc.auditStage6Prompts(d.clips || [], {
        totalDocSec: (d.clips || []).length * standardClipSec,
        rawText: raw,
        previousTags: prevTags,
      })
    );
    tryPut(`${id} | etiquetas de rol`, () =>
      refs.map((r: any) => [r.tag, sp.isAnonymousRoleReferenceTag(r.tag, r)])
    );
    for (const c of process.env.SIN_CLIPS ? [] : d.clips || []) {
      const k = `${id} | clip ${c.clipNumber}`;
      const dur = c.clipNumber === 1 ? clip1Sec : standardClipSec;
      if (c.videoPrompt) {
        tryPut(`${k} | video limpio`, () =>
          sp.sanitizeVideoClipPromptForFlowSafety(c.videoPrompt, refs, undefined, {
            clipNumber: c.clipNumber,
            durationSec: dur,
          })
        );
        tryPut(`${k} | video físico`, () =>
          sp.ensureAntiMutationPhysicsInPrompt(c.videoPrompt, false, standardClipSec, refs)
        );
      }
      if (c.imagePrompt) {
        tryPut(`${k} | imagen limpia`, () =>
          sp.sanitizeImagePromptForFlowSafety(c.imagePrompt, refs, undefined, {
            isStaticBroll: Boolean(c.isStaticBroll),
            clipNumber: c.clipNumber,
            durationSec: dur,
          })
        );
        tryPut(`${k} | imagen física`, () =>
          sp.ensureAntiMutationPhysicsInPrompt(c.imagePrompt, true, standardClipSec, refs)
        );
        tryPut(`${k} | solo imagen`, () => sp.isImageOnlyBrollPrompt(c.imagePrompt));
      }
      tryPut(`${k} | personas`, () =>
        sp.detectPromptSceneHasHumanSubjects(`${c.imagePrompt || ''} ${c.videoPrompt || ''}`, refs)
      );
    }
  }
  tryPut('fusión de la lista consigo misma', () =>
    cs.mergeDocumentariesLists(docs, docs).map((d: any) => ({
      id: d.id,
      sha: createHash('sha1').update(JSON.stringify({ ...d, updatedAt: 0, _mergeStamp: 0 })).digest('hex'),
    }))
  );
  tryPut('fusión: docs sin clips contra docs', () =>
    cs
      .mergeDocumentariesLists(
        docs.map((d) => ({ ...d, clips: (d.clips || []).slice(0, 3) })),
        docs
      )
      .map((d: any) => ({
        id: d.id,
        sha: createHash('sha1').update(JSON.stringify({ ...d, updatedAt: 0, _mergeStamp: 0 })).digest('hex'),
      }))
  );
  fs.writeFileSync(outFile, JSON.stringify(out));
  console.log(
    'claves:',
    Object.keys(out).length,
    '· errores:',
    Object.values(out).filter((v) => v.startsWith('ERROR: ')).length
  );
}

main().catch((e) => {
  console.error(String(e?.stack || e).slice(0, 600));
  process.exit(1);
});
