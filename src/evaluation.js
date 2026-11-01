import path from 'node:path';
import { readJson, saveJson, documentsFile } from './grabber.js';
import { indexDocuments } from './database.js';
import { retrieve } from './retrieval.js';
import { generate } from './generation.js';
import { hash } from './processing.js';
import { requestJson } from './embeddings.js';

export async function assessAnswer(item, answer, config) {
  if (!answer) return null;
  if (!item.expectedUrls.length) return { score: answer.answered ? 0 : 2, method: 'refusal', reason: answer.answered ? 'Ожидался отказ: ответа в корпусе нет.' : 'Правильный отказ.' };
  if (!answer.answered) return { score: 0, method: 'reference', reason: 'Отказ при наличии ответа в документах.' };
  if (!config.evaluation.answerJudge.enabled) return { score: null, method: 'disabled', reason: 'Оценка ответа отключена.' };
  if (!item.referenceAnswer) return { score: null, method: 'reference', reason: 'Для вопроса не задан эталонный ответ.' };
  try {
    const result = await requestJson(`${config.ollamaUrl}/api/chat`, {
      model: config.generationModel, stream: false, think: false,
      options: { ...config.generationModes.precise, num_predict: config.evaluation.answerJudge.numPredict },
      format: { type: 'object', properties: { score: { type: 'integer', enum: [0, 1, 2] }, reason: { type: 'string' } }, required: ['score', 'reason'] },
      messages: [{ role: 'system', content: config.evaluation.answerJudge.prompt }, { role: 'user', content: JSON.stringify({ question: item.question, referenceAnswer: item.referenceAnswer, answer: answer.answer }) }]
    }, config.modelTimeout);
    const assessment = JSON.parse(result.message.content);
    if (![0, 1, 2].includes(assessment.score) || typeof assessment.reason !== 'string' || !assessment.reason.trim()) throw new Error('Некорректная оценка модели.');
    return { score: assessment.score, method: 'llm-as-judge', reason: assessment.reason };
  } catch (error) { return { score: null, method: 'llm-as-judge', reason: `Оценка недоступна: ${error.message}` }; }
}

export function retrievalMetrics(hits, expectedUrls, topK = hits.length) {
  if (!expectedUrls.length) return null;
  hits = hits.slice(0, topK);
  const expected = new Set(expectedUrls);
  const relevant = hits.filter(hit => expected.has(hit.payload.url));
  const rank = hits.findIndex(hit => expectedUrls.includes(hit.payload.url)) + 1;
  return { precisionAtK: relevant.length / Math.max(1, topK), recallAtK: new Set(relevant.map(hit => hit.payload.url)).size / expected.size, reciprocalRank: rank > 0 ? 1 / rank : 0, hit: rank > 0 ? 1 : 0 };
}
export async function evaluate(config) {
  const allQuestions = await readJson(path.join(config.experimentsDirectory, 'questions.json'), null);
  const questions = allQuestions?.filter(item => !config.evaluation.questionIds.length || config.evaluation.questionIds.includes(item.id));
  const corpus = await readJson(documentsFile(config), { documents: [] });
  if (!questions?.length || !corpus.documents.length) throw new Error('Нужны documents.json и experiments/questions.json.');
  const documents = new Map(corpus.documents.map(d => [d.url, d]));
  for (const item of questions) for (const url of item.expectedUrls) {
    if (!documents.get(url)?.text.toLowerCase().includes(item.evidence.toLowerCase())) throw new Error(`Вопрос ${item.id}: подтверждающий текст не найден в собранном ${url}. Проверьте questions.json для текущего sourceUrl.`);
  }
  const file = path.join(config.experimentsDirectory, `results-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  const report = { startedAt: new Date().toISOString(), sourceUrl: config.sourceUrl, corpusHash: hash(JSON.stringify(corpus.documents.map(({ url, contentHash }) => ({ url, contentHash })))), runs: [] };
  const variants = config.evaluation.variants.filter(item => !config.evaluation.variantNames.length || config.evaluation.variantNames.includes(item.name));
  if (!variants.length) throw new Error('Нет выбранных вариантов экспериментов: проверьте evaluation.variantNames.');
  for (const variant of variants) {
    const settings = { ...config, ...variant };
    const run = { name: variant.name, settings: Object.fromEntries(['chunkStrategy', 'chunkSize', 'chunkOverlap', 'embeddingModel', 'generationModel', 'topK', 'similarityThreshold', 'rerankerEnabled', 'rerankerWeight', 'promptVariant', 'generationMode'].map(key => [key, settings[key]])), rows: [] };
    report.runs.push(run);
    console.log(`Эксперимент: ${variant.name}`);
    try {
      run.index = await indexDocuments(settings);
      for (const [index, item] of questions.entries()) {
        console.log(`\n[${index + 1}/${questions.length}] Вопрос ${item.id}: ${item.question}`);
        const start = Date.now();
        try {
          const hits = await retrieve(item.question, settings, run.index);
          const metrics = retrievalMetrics(hits, item.expectedUrls, settings.topK);
          const answer = config.evaluation.generateAnswers ? await generate(item.question, hits, settings) : null;
          const sources = answer ? answer.sources : [...new Map(hits.map(hit => [hit.payload.url, { title: hit.payload.title, url: hit.payload.url }])).values()];
          const correctRefusal = !item.expectedUrls.length && answer ? !answer.answered : null;
          const row = { questionId: item.id, question: item.question, answer: answer?.answer ?? null, sources, metrics, correctRefusal, milliseconds: Date.now() - start, manualQuality: null, manualNotes: '' };
          run.rows.push(row);
          await saveJson(file, report);
          if (answer) {
            console.log(`Ответ: ${answer.answer}`);
            for (const source of answer.sources) console.log(`Источник: ${source.title}\n${source.url}`);
          } else {
            console.log(`Найдено фрагментов: ${hits.length}. Генерация отключена.`);
            for (const source of sources) console.log(`Источник: ${source.url}`);
          }
          if (metrics) console.log(`Оценка поиска: Precision@${settings.topK}=${metrics.precisionAtK.toFixed(3)}; Recall@${settings.topK}=${metrics.recallAtK.toFixed(3)}; RR=${metrics.reciprocalRank.toFixed(3)}; Hit=${metrics.hit}`);
          else console.log(`Оценка отказа: ${correctRefusal === null ? 'генерация отключена' : correctRefusal ? 'правильный отказ' : 'ошибочный ответ — ожидался отказ'}. Метрики поиска: н/д.`);
          if (answer) {
            if (answer.answered && item.expectedUrls.length && settings.evaluation.answerJudge.enabled) console.log('Оценка правильности ответа...');
            row.answerAssessment = await assessAnswer(item, answer, settings);
            console.log(`Оценка ответа: ${row.answerAssessment.score === null ? 'н/д' : row.answerAssessment.score + '/2'} — ${row.answerAssessment.reason}`);
          }
          row.milliseconds = Date.now() - start;
          console.log(`Время: ${((Date.now() - start) / 1000).toFixed(1)} с`);
        } catch (error) {
          run.rows.push({ questionId: item.id, question: item.question, error: error.message });
          console.error(`Ошибка в вопросе ${item.id}: ${error.message}`);
        }
        await saveJson(file, report);
      }
      const relevant = run.rows.filter(row => row.metrics);
      const negatives = run.rows.filter(row => typeof row.correctRefusal === 'boolean');
      const assessed = relevant.filter(row => Number.isInteger(row.answerAssessment?.score));
      run.summary = {
        answerScore: assessed.length ? assessed.reduce((sum, row) => sum + row.answerAssessment.score, 0) / assessed.length : null,
        answersAssessed: assessed.length,
        precisionAtK: relevant.length ? relevant.reduce((s, r) => s + r.metrics.precisionAtK, 0) / relevant.length : null,
        recallAtK: relevant.length ? relevant.reduce((s, r) => s + r.metrics.recallAtK, 0) / relevant.length : null,
        hitRateAtK: relevant.length ? relevant.reduce((s, r) => s + r.metrics.hit, 0) / relevant.length : null,
        mrr: relevant.length ? relevant.reduce((s, r) => s + r.metrics.reciprocalRank, 0) / relevant.length : null,
        answerableEvaluated: relevant.length,
        errors: run.rows.filter(row => row.error).length,
        noAnswerAccuracy: negatives.length ? negatives.filter(row => row.correctRefusal).length / negatives.length : null
      };
      const format = value => value === null ? 'н/д' : value.toFixed(3);
      console.log(`\nИтоги ${variant.name}: Precision@${settings.topK}=${format(run.summary.precisionAtK)}; Recall@${settings.topK}=${format(run.summary.recallAtK)}; MRR=${format(run.summary.mrr)}; Hit Rate=${format(run.summary.hitRateAtK)}; правильные отказы=${format(run.summary.noAnswerAccuracy)}; ошибок=${run.summary.errors}`);
      console.log(`Средняя оценка ответа: ${format(run.summary.answerScore)} из 2; оценено: ${run.summary.answersAssessed}.`);
    } catch (error) { run.error = error.message; }
    await saveJson(file, report);
  }
  console.log(`Результаты: ${file}`);
  if (report.runs.some(run => run.error || run.rows.some(row => row.error))) throw new Error('Часть экспериментов не выполнена. Ошибки сохранены в отчёте.');
  return { file, report };
}
