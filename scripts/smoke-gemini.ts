import {
  ApiError,
  FunctionCallingConfigMode,
  GoogleGenAI,
  Type,
} from '@google/genai'
import { z } from 'zod'

async function probe() {
  const apiKey = process.env.GEMINI_API_KEY
  const model = process.env.GEMINI_MODEL
  if (!apiKey || !model) {
    console.error(
      'Gemini probe blocked. Set GEMINI_API_KEY for a free-tier project and GEMINI_MODEL.',
    )
    process.exitCode = 1
    return
  }

  const ai = new GoogleGenAI({
    apiKey,
    vertexai: false,
    httpOptions: { timeout: 10_000 },
  })
  const name = 'inspect_workspace'
  try {
    const response = await ai.models.generateContent({
      model,
      contents: 'Inspect the workspace named example.',
      config: {
        maxOutputTokens: 128,
        toolConfig: {
          functionCallingConfig: {
            mode: FunctionCallingConfigMode.ANY,
            allowedFunctionNames: [name],
          },
        },
        tools: [
          {
            functionDeclarations: [
              {
                name,
                description: 'Inspect the named test workspace.',
                parameters: {
                  type: Type.OBJECT,
                  properties: { workspace: { type: Type.STRING } },
                  required: ['workspace'],
                },
              },
            ],
          },
        ],
      },
    })
    const call = z
      .tuple([
        z.object({
          name: z.literal(name),
          args: z.strictObject({ workspace: z.literal('example') }),
        }),
      ])
      .safeParse(response.functionCalls)
    if (!call.success) {
      console.error('Gemini returned an unexpected tool call.')
      process.exitCode = 1
      return
    }
    console.log(
      'Gemini returned the expected tool call.',
      response.modelVersion ?? model,
    )
  } catch (error) {
    const status = error instanceof ApiError ? error.status : 'unavailable'
    console.error('Gemini tool-calling probe failed.', status)
    process.exitCode = 1
  }
}

await probe()
