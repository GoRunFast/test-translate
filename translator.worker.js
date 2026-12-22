import { pipeline, env, TextStreamer } from './lib/transformers.min.js';

// Строго локальный режим без обращений к Hugging Face
env.allowRemoteModels = false;
env.allowLocalModels = true;
env.localModelPath = './models/';
env.useBrowserCache = true;
env.backends.onnx.wasm.wasmPaths = './lib/';

const pipelines = {};
let isAborted = false;

const LOCAL_MODELS = {
  'en-ru': 'opus-mt-en-ru',
  'ru-en': 'opus-mt-ru-en'
};

function splitIntoParagraphsAndSentences(text, lang) {
  const segmenter = new Intl.Segmenter(lang, { granularity: 'sentence' });
  const paragraphs = text.split(/(\r?\n+)/);

  return paragraphs.map((part) => {
    if (/^\r?\n+$/.test(part) || part.trim() === '') {
      return { isSeparator: true, text: part };
    }
    const sentences = Array.from(segmenter.segment(part), (s) => s.segment);
    return { isSeparator: false, sentences };
  });
}

self.addEventListener('message', async (event) => {
  const { id, type, pair, text } = event.data;

  if (type === 'abort') {
    isAborted = true;
    return;
  }

  const folderName = LOCAL_MODELS[pair];
  if (!folderName) {
    self.postMessage({ id, type: 'error', error: `Локальная модель для ${pair} не настроена` });
    return;
  }

  try {
    if (!pipelines[pair]) {
      pipelines[pair] = await pipeline('translation', folderName, {
        dtype: 'q8',
        progress_callback: (info) => {
          if (info.status === 'progress') {
            self.postMessage({
              type: 'progress',
              percent: Math.round(info.progress),
              label: `Загрузка локальной модели (${info.file})`
            });
          }
        }
      });
    }

    if (type === 'init') {
      self.postMessage({ id, type: 'ready' });
      return;
    }

    if (type === 'translate') {
      isAborted = false;
      const [srcLang] = pair.split('-');
      const structure = splitIntoParagraphsAndSentences(text, srcLang);

      let completedText = '';

      for (const block of structure) {
        if (isAborted) break;

        if (block.isSeparator) {
          completedText += block.text;
          self.postMessage({ id, type: 'stream', fullText: completedText });
          continue;
        }

        for (let i = 0; i < block.sentences.length; i++) {
          if (isAborted) break;
          const cleanSentence = block.sentences[i].trim();
          if (!cleanSentence) continue;

          let currentSentenceText = '';
          const streamer = new TextStreamer(pipelines[pair].tokenizer, {
            skip_prompt: true,
            skip_special_tokens: true,
            callback_function: (tokenText) => {
              currentSentenceText += tokenText;
              const space = completedText && !completedText.endsWith('\n') ? ' ' : '';
              self.postMessage({
                id,
                type: 'stream',
                fullText: completedText + space + currentSentenceText
              });
            }
          });

          const output = await pipelines[pair](cleanSentence, { streamer });
          const finalSentence = output[0].translation_text.trim();
          const space = completedText && !completedText.endsWith('\n') ? ' ' : '';
          completedText += space + finalSentence;

          self.postMessage({ id, type: 'stream', fullText: completedText });
        }
      }

      self.postMessage({ id, type: 'result', fullText: completedText });
    }
  } catch (err) {
    self.postMessage({ id, type: 'error', error: err.message });
  }
});
