/**
 * The whisper.cpp models a person can choose, pinned. Sources, checked on 2026-11-10:
 *  - the names, files and URLs: whisper.cpp's own models/download-ggml-model.sh (https://github.com/ggml-org/whisper.cpp,
 *    models/download-ggml-model.sh): `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-<name>.bin`, and for
 *    the tinydiarize model `https://huggingface.co/akashmjn/tinydiarize-whisper.cpp/resolve/main/ggml-small.en-tdrz.bin`;
 *  - sha1: the SHA column of whisper.cpp's models/README.md (the project's own table, a checksum of the file);
 *  - bytes and sha256: the sizes and Git LFS object ids Hugging Face reports for those same files (its tree API).
 * A download is kept only when its size, SHA-1 and SHA-256 all match.
 */

export interface ModelSpec {
  /** The name whisper.cpp uses: "base", "small.en", "large-v3-turbo". */
  name: string
  label: string
  file: string
  bytes: number
  sha1: string
  sha256: string
  /** True for the .en models and small.en-tdrz: they transcribe English only. */
  englishOnly: boolean
  /** The tinydiarize model: marks speaker turns when run with -tdrz. */
  tdrz?: boolean
  /** Speed against accuracy, in words a person reads. */
  speed: string
  host: 'whisper.cpp' | 'tinydiarize'
}

const spec = (s: Omit<ModelSpec, 'file' | 'host' | 'englishOnly'> & { englishOnly?: boolean; host?: ModelSpec['host'] }): ModelSpec => ({
  ...s,
  file: `ggml-${s.name}.bin`,
  englishOnly: s.englishOnly ?? s.name.includes('.en'),
  host: s.host ?? 'whisper.cpp',
})

export const MODELS = {
  tiny: spec({ name: 'tiny', label: 'Tiny', bytes: 77_691_713, sha1: 'bd577a113a864445d4c299885e0cb97d4ba92b5f', sha256: 'be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21', speed: 'Fastest and smallest; rough on names and accents' }),
  'tiny.en': spec({ name: 'tiny.en', label: 'Tiny (English)', bytes: 77_704_715, sha1: 'c78c86eb1a8faa21b369bcd33207cc90d64ae9df', sha256: '921e4cf8686fdd993dcd081a5da5b6c365bfde1162e72b08d75ac75289920b1f', speed: 'Fastest; English only, a little better than Tiny at English' }),
  base: spec({ name: 'base', label: 'Base', bytes: 147_951_465, sha1: '465707469ff3a37a2b9b8d8f89f2f99de7299dac', sha256: '60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe', speed: 'Fast; good for clear speech' }),
  'base.en': spec({ name: 'base.en', label: 'Base (English)', bytes: 147_964_211, sha1: '137c40403d78fd54d454da0f9bd998f78703390c', sha256: 'a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002', speed: 'Fast; English only' }),
  small: spec({ name: 'small', label: 'Small', bytes: 487_601_967, sha1: '55356645c2b361a969dfd0ef2c5a50d530afd8d5', sha256: '1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b', speed: 'Moderate; a solid default for most voices' }),
  'small.en': spec({ name: 'small.en', label: 'Small (English)', bytes: 487_614_201, sha1: 'db8a495a91d927739e50b3fc1cc4c6b8f6c2d022', sha256: 'c6138d6d58ecc8322097e0f987c32f1be8bb0a18532a3f88f734d1bbf9c41e5d', speed: 'Moderate; English only' }),
  'small.en-tdrz': spec({ name: 'small.en-tdrz', label: 'Small (English, speaker turns)', bytes: 487_614_184, sha1: 'b6c6e7e89af1a35c08e6de56b66ca6a02a2fdfa1', sha256: 'ceac3ec06d1d98ef71aec665283564631055fd6129b79d8e1be4f9cc33cc54b4', tdrz: true, englishOnly: true, host: 'tinydiarize', speed: 'Moderate; English only; marks who is talking in one mixed track (Speaker 1, Speaker 2)' }),
  medium: spec({ name: 'medium', label: 'Medium', bytes: 1_533_763_059, sha1: 'fd9727b6e1217c2f614f9b698455c4ffd82463b4', sha256: '6c14d5adee5f86394037b4e4e8b59f1673b6cee10e3cf0b11bbdbee79c156208', speed: 'Slow on a CPU, comfortable on a GPU; accurate on accents and jargon' }),
  'medium.en': spec({ name: 'medium.en', label: 'Medium (English)', bytes: 1_533_774_781, sha1: '8c30f0e44ce9560643ebd10bbe50cd20eafd3723', sha256: 'cc37e93478338ec7700281a7ac30a10128929eb8f427dda2e865faa8f6da4356', speed: 'Slow on a CPU, fine on a GPU; English only' }),
  'large-v3': spec({ name: 'large-v3', label: 'Large v3', bytes: 3_095_033_483, sha1: 'ad82bf6a9043ceed055076d0fd39f5f186ff8062', sha256: '64d182b440b98d5203c4f9bd541544d84c605196c4f7b845dfa11fb23594d1e2', speed: 'Most accurate and slowest; wants a GPU and several GB of free memory' }),
  'large-v3-turbo': spec({ name: 'large-v3-turbo', label: 'Large v3 Turbo', bytes: 1_624_555_275, sha1: '4af2b29d7ec73d781377bfd1758ca957a807e941', sha256: '1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69', speed: 'Close to Large v3 accuracy, about half the size and much faster; the best choice with a GPU' }),
} as const satisfies Record<string, ModelSpec>

export type ModelName = keyof typeof MODELS
export const MODEL_NAMES = Object.keys(MODELS) as ModelName[]

export function isModelName(name: string): name is ModelName {
  return Object.hasOwn(MODELS, name)
}

/** Where whisper.cpp's own download script fetches a model from. */
export function modelUrl(name: ModelName): string {
  const m: ModelSpec = MODELS[name]
  const host = m.host === 'tinydiarize' ? 'https://huggingface.co/akashmjn/tinydiarize-whisper.cpp' : 'https://huggingface.co/ggerganov/whisper.cpp'
  return `${host}/resolve/main/${m.file}`
}

/** The model to use when the chosen one is not downloaded and a quick one will do (live captions): smallest first. */
export const QUICK_ORDER: ModelName[] = ['tiny.en', 'tiny', 'base.en', 'base', 'small.en', 'small']
