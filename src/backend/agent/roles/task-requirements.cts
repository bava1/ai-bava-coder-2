export function isConsultation(prompt: string): boolean {
  return /^\s*(?:(?:please[, ]+|could you\s+|can you\s+|пожалуйста[, ]+|можешь\s+(?:ли\s+)?|не\s+подскажешь[, ]+))*(?:how\b|what\b|why\b|explain\b|show (?:me )?(?:an? )?(?:example|how)\b|как\s|что\s|зачем\s|почему\s|объясни|поясни|подскажи|расскажи|покажи(?:\s+мне)?\s+пример)/iu.test(prompt);
}

export function taskProhibitions(prompt: string): {
  forbidWrite: boolean;
  forbidBuild: boolean;
  forbidApplication: boolean;
} {
  return {
    forbidWrite:
      /\b(?:read[- ]only|(?:do\s+not|don't|never)\s+(?:modify|edit|change|touch|create|write|update|delete|remove)\s+(?:any\s+)?files?)\b/iu.test(prompt) ||
      /(?:^|[\s,;:.!?("«])(?:не\s+(?:изменяй|меняй|редактируй|правь|трогай|создавай|удаляй)(?:\s+никакие)?\s+файл|без\s+(?:изменения|изменений|правки|правок|редактирования)\s+файл)/iu.test(prompt),
    forbidBuild:
      /\b(?:do\s+not|don't|never)\s+(?:run\s+|execute\s+)?(?:a\s+|the\s+)?build\b/iu.test(prompt) ||
      /(?:^|[\s,;:.!?("«])(?:не\s+(?:собирай|выполняй\s+сборку|запускай\s+сборку)|без\s+сборки)/iu.test(prompt),
    forbidApplication:
      /\b(?:do\s+not|don't|never)\s+(?:run|start|launch)\s+(?:the\s+|this\s+|an?\s+)?(?:app(?:lication)?|server|it)\b/iu.test(prompt) ||
      /(?:^|[\s,;:.!?("«])(?:не\s+(?:запускай|стартуй)(?:\s+(?:приложение|сервер|его))?|без\s+запуска(?:\s+(?:приложения|сервера))?)/iu.test(prompt),
  };
}

export function taskRequirements(prompt: string): { needsWrite: boolean; needsTests: boolean } {
  const consultation = isConsultation(prompt);
  const { forbidWrite } = taskProhibitions(prompt);
  return {
    needsWrite: !consultation && !forbidWrite && (/(?:^|[.!?;,\n]\s*|\b(?:to|and|then|please|could you|can you|need to|must)[, ]+)\b(?:create|build|implement|add|edit|change|update|fix|repair|refactor|write|make|delete|remove|rename|move)\b/iu.test(prompt) ||
      /(?:^|[\s,;:.!?("«])(?:создай|создать|создадим|сделай|сделать|сделаем|реализуй|реализовать|напиши|написать|добавь|добавить|измени|изменить|исправь|исправить|почини|починить|поправь|поправить|обнови|обновить|разработай|разработать|удали|удалить|переименуй|переименовать|перемести|переместить|отрефактори|рефактори|рефакторить|рефакторни|проведи рефакторинг|рефакторинг)(?=$|[\s,;:.!?)"»])/iu.test(prompt)),
    needsTests: !consultation && /(?:\b(?:run|execute|rerun)\b.{0,35}\btests?\b|(?:запусти|выполни|прогони|запустить).{0,35}тест)/iu.test(prompt),
  };
}
