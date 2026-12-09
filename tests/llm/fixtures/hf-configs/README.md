# Hugging Face hub configurations

Each `<owner>/<repo>.json` is that repository's `config.json`, downloaded
unchanged from `https://huggingface.co/<owner>/<repo>/resolve/<revision>/config.json`.
The tests read them to check that real hub configurations are accepted or
refused exactly as intended. Only configurations are kept: no weights,
tokenizers, or model cards.

| File | Repository | Revision | Licence |
|---|---|---|---|
| microsoft/Phi-3-mini-4k-instruct.json | [microsoft/Phi-3-mini-4k-instruct](https://huggingface.co/microsoft/Phi-3-mini-4k-instruct) | f39ac1d28e925b323eae81227eaba4464caced4e | MIT |
