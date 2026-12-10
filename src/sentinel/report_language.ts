/** @module sentinel/report_language */

const spanish = {
  "Case hint": "Pista del caso",
  "Finding decision": "Decisión sobre el hallazgo",
  "Incident decision": "Decisión sobre el incidente",
  "Incident inputs": "Incidentes incluidos",
  "What would you like Sentinel to assess or review?": "¿Qué te gustaría que Sentinel evaluara o revisara?",
  "Which service or asset should the assessment cover, and what do you want to find out?": "¿Qué servicio o activo quieres evaluar y qué quieres averiguar?",
  "Start an assessment with this goal?": "¿Iniciar una evaluación con este objetivo?",
  "Assessment request cancelled.": "Solicitud de evaluación cancelada.",
  "Sentinel commands": "Comandos de Sentinel",
  "List ranked findings": "Enumerar hallazgos por prioridad",
  "Show evidence and mitigation links":
    "Mostrar vínculos de evidencia y mitigación",
  "Show dependent assets": "Mostrar activos dependientes",
  "Walk linked graph records": "Recorrer los registros vinculados",
  "Find the shortest relationship path":
    "Buscar la ruta de relaciones más corta",
  "Trace saved assessment relationships":
    "Rastrear relaciones guardadas de la evaluación",
  "Search or inspect saved graph records":
    "Buscar o inspeccionar registros guardados",
  "Coordinate an assessment": "Coordinar una evaluación",
  "Show or select the assessment case": "Mostrar o seleccionar el caso",
  "Show session mode": "Mostrar el modo de sesión",
  "Return to normal chat": "Volver al chat normal",
  "Sentinel mode is on.": "El modo Sentinel está activado.",
  "Sentinel mode is off.": "El modo Sentinel está desactivado.",
  "Use /sentinel on, /sentinel off, or /sentinel status.":
    "Use /sentinel on, /sentinel off o /sentinel status.",
  "Enter a Sentinel command. Chat depth is 0–{depth}.":
    "Introduzca un comando de Sentinel. La profundidad de chat es de 0 a {depth}.",
  "The requested Sentinel assessment revision is unavailable.":
    "La revisión de Sentinel solicitada no está disponible.",
  "The requested provenance node is unavailable.":
    "El nodo de procedencia solicitado no está disponible.",
  "The requested Sentinel provenance or path endpoint is unavailable.":
    "La procedencia o el extremo de ruta solicitado no está disponible.",
  "The operator-managed Sentinel snapshot is unavailable or invalid.":
    "La instantánea de Sentinel gestionada por el operador no está disponible o no es válida.",
  "A requested graph endpoint is unavailable.":
    "Un extremo del grafo solicitado no está disponible.",
  "The requested node is unavailable for that query.":
    "El nodo solicitado no está disponible para esa consulta.",
  "The result exceeds the chat output limit. Use a smaller trace depth or the Sentinel CLI to view it.":
    "El resultado supera el límite del chat. Reduzca la profundidad del rastreo o consulte el resultado en la CLI de Sentinel.",
  "Sentinel case: {caseId}.": "Caso de Sentinel: {caseId}.",
  "Turn on Sentinel mode before choosing an assessment case.":
    "Active el modo Sentinel antes de elegir un caso.",
  "That Sentinel case is unavailable.":
    "Ese caso de Sentinel no está disponible.",
  "The selected Sentinel case is unavailable.":
    "El caso de Sentinel seleccionado no está disponible.",
  "Sentinel accepts text requests.": "Sentinel admite solicitudes de texto.",
  "Use /sentinel-agent followed by a defensive investigation question with Sentinel model access enabled.":
    "Habilite el acceso al modelo de Sentinel y escriba /sentinel-agent seguido de una pregunta de investigación defensiva.",
  "Sentinel assessment stopped.": "Evaluación de Sentinel detenida.",
  "There is no active Sentinel assessment.":
    "No hay ninguna evaluación de Sentinel activa.",
  "The assessment state did not change.":
    "El estado de la evaluación no cambió.",
  "Sentinel assessment paused.": "Evaluación de Sentinel en pausa.",
  "Sentinel assessment resumed.": "Evaluación de Sentinel reanudada.",
  "There is no Sentinel assessment. Use `assessment start`.":
    "No hay una evaluación de Sentinel. Use `assessment start`.",
  "Sentinel could not update the assessment. Check the current status and operator-published inputs.":
    "Sentinel no pudo actualizar la evaluación. Compruebe el estado y los datos publicados por el operador.",
  "Assessment history": "Historial de evaluación",
  "Assessment observations": "Observaciones de la evaluación",
  "Sentinel investigation report": "Informe de investigación de Sentinel",
  "Saved revision": "Revisión guardada",
  "Updated": "Actualizado",
  "Goal completed": "Objetivo completado",
  "Completed goal": "Objetivo alcanzado",
  "Completion note": "Nota de finalización",
  "Stopped": "Detenido",
  "Paused": "En pausa",
  "Active": "Activo",
  "Assessment state": "Estado de la evaluación",
  "Operator goal": "Objetivo del operador",
  "Evidence revision": "Revisión de la evidencia",
  "Worker findings and control rechecks":
    "Hallazgos del agente y verificaciones de controles",
  "Control recheck": "Nueva verificación del control",
  "Imported observations": "Observaciones importadas",
  "Findings, severities, and links reflect the source graph. A mitigation link alone does not establish that a control was deployed or verified.":
    "Los hallazgos, los niveles de gravedad y los vínculos corresponden al grafo de origen. Un vínculo de mitigación por sí solo no demuestra que se haya implementado o verificado un control.",
  "No graph snapshot was supplied.":
    "No se proporcionó una instantánea del grafo.",
  "The imported graph contains no findings.":
    "El grafo importado no contiene hallazgos.",
  "Finding ID": "ID del hallazgo",
  "Severity": "Gravedad",
  "Analyst disposition": "Disposición del analista",
  "Finding category": "Categoría del hallazgo",
  "Remediation status": "Estado de remediación",
  "Withdrawn": "Retirado",
  "Reordered": "Reordenado",
  "Reported severity": "Gravedad registrada",
  "Source label": "Etiqueta de origen",
  "Affected asset IDs": "ID de los activos afectados",
  "Control verification changes": "Cambios en la verificación de controles",
  "Earlier state": "Estado anterior",
  "Current state": "Estado actual",
  "Recorded control verification": "Verificación de controles registrada",
  "Control ID": "ID del control",
  "Verified at": "Verificado el",
  "Valid until": "Válido hasta",
  "pass": "Aprobado",
  "fail": "Fallido",
  "stale": "Vencido",
  "unverified": "Sin verificar",
  "Mitigation IDs": "ID de las mitigaciones",
  "Evidence IDs": "ID de la evidencia",
  "None linked": "Sin vínculos",
  "Derived assessment observations": "Observaciones derivadas de la evaluación",
  "Task outcomes summarize the supplied evidence. A completed task or correlated alert does not verify an incident, exploitation, or attribution.":
    "Los resultados de las tareas resumen la evidencia proporcionada. Una tarea completada o una alerta correlacionada no confirma un incidente, una explotación ni una atribución.",
  "Task": "Tarea",
  "Worker": "Agente",
  "State": "Estado",
  "Prerequisites": "Requisitos previos",
  "Required input or reason": "Entrada requerida o motivo",
  "No assessment results have been saved.":
    "No se han guardado resultados de la evaluación.",
  "Adaptive task observations": "Observaciones de las tareas adaptativas",
  "Goal": "Objetivo",
  "Task ID": "ID de la tarea",
  "Task kind": "Tipo de tarea",
  "Prerequisite IDs": "ID de los requisitos previos",
  "Reported evidence IDs": "ID de la evidencia registrada",
  "Planner reason": "Motivo del planificador",
  "Model planner": "Planificador basado en un modelo",
  "Attempt": "Intento",
  "Model planning attempts": "Intentos de planificación del modelo",
  "Finished": "Finalizado",
  "Started": "Iniciado",
  "Adaptive task transitions": "Transiciones de las tareas adaptativas",
  "Adaptive worker notes": "Notas de los agentes adaptativos",
  "Relationship sources": "Fuentes de las relaciones",
  "Reporting case": "Caso informante",
  "Original source endpoint": "Extremo de origen original",
  "Original destination endpoint": "Extremo de destino original",
  "Snapshot digest": "Huella de la instantánea",
  "Showing {count} of {total} relationship sources.":
    "Se muestran {count} de {total} fuentes de relaciones.",
  "Operator finding reviews": "Revisiones de hallazgos por operadores",
  "Operator incident reviews": "Revisiones de incidentes por operadores",
  "Provenance": "Procedencia",
  "The saved links resolve to {nodes} graph records and {edges} relationships.":
    "Los vínculos guardados corresponden a {nodes} registros del grafo y {edges} relaciones.",
  "Unresolved references in this report total {count}.":
    "Este informe contiene {count} referencias sin resolver.",
  "First {count} unresolved references shown.":
    "Se muestran las primeras {count} referencias sin resolver.",
  "Review notes": "Notas de revisión",
  "These notes contain unverified review analysis and require independent corroboration.":
    "Estas notas contienen análisis sin verificar que requieren corroboración independiente.",
  "No review notes were saved for this revision.":
    "No se guardaron notas de revisión para esta revisión.",
} as const;

type ReportMessage = keyof typeof spanish;
const ko: Record<ReportMessage, string> = {
  "Case hint": "사례 힌트",
  "Finding decision": "발견 사항 결정",
  "Incident decision": "인시던트 결정",
  "Incident inputs": "입력 인시던트",
  "What would you like Sentinel to assess or review?": "Sentinel이 무엇을 평가하거나 검토하면 될까요?",
  "Which service or asset should the assessment cover, and what do you want to find out?": "어떤 서비스나 자산을 평가하고 무엇을 확인하고 싶으신가요?",
  "Start an assessment with this goal?": "이 목표로 평가를 시작할까요?",
  "Assessment request cancelled.": "평가 요청을 취소했습니다.",
  "Sentinel commands": "Sentinel 명령",
  "List ranked findings": "우선순위별 발견 사항 표시",
  "Show evidence and mitigation links": "증거 및 완화 연결 표시",
  "Show dependent assets": "종속 자산 표시",
  "Walk linked graph records": "연결된 그래프 기록 탐색",
  "Find the shortest relationship path": "최단 관계 경로 찾기",
  "Trace saved assessment relationships": "저장된 평가 관계 추적",
  "Search or inspect saved graph records": "저장된 그래프 기록 검색 또는 검사",
  "Coordinate an assessment": "평가 조정",
  "Show or select the assessment case": "평가 사례 표시 또는 선택",
  "Show session mode": "세션 모드 표시",
  "Return to normal chat": "일반 채팅으로 돌아가기",
  "Sentinel mode is on.": "Sentinel 모드가 켜져 있습니다.",
  "Sentinel mode is off.": "Sentinel 모드가 꺼져 있습니다.",
  "Use /sentinel on, /sentinel off, or /sentinel status.":
    "/sentinel on, /sentinel off 또는 /sentinel status를 사용하세요.",
  "Enter a Sentinel command. Chat depth is 0–{depth}.":
    "Sentinel 명령을 입력하세요. 채팅의 탐색 깊이는 0~{depth}입니다.",
  "The requested Sentinel assessment revision is unavailable.":
    "요청한 Sentinel 평가 리비전을 사용할 수 없습니다.",
  "The requested provenance node is unavailable.":
    "요청한 출처 노드를 사용할 수 없습니다.",
  "The requested Sentinel provenance or path endpoint is unavailable.":
    "요청한 Sentinel 출처 또는 경로 끝점을 사용할 수 없습니다.",
  "The operator-managed Sentinel snapshot is unavailable or invalid.":
    "운영자가 관리하는 Sentinel 스냅샷을 사용할 수 없거나 유효하지 않습니다.",
  "A requested graph endpoint is unavailable.":
    "요청한 그래프 끝점을 사용할 수 없습니다.",
  "The requested node is unavailable for that query.":
    "해당 쿼리에서 요청한 노드를 사용할 수 없습니다.",
  "The result exceeds the chat output limit. Use a smaller trace depth or the Sentinel CLI to view it.":
    "결과가 채팅 출력 한도를 초과합니다. 추적 깊이를 줄이거나 Sentinel CLI에서 확인하세요.",
  "Sentinel case: {caseId}.": "Sentinel 사례: {caseId}.",
  "Turn on Sentinel mode before choosing an assessment case.":
    "평가 사례를 선택하기 전에 Sentinel 모드를 켜세요.",
  "That Sentinel case is unavailable.":
    "해당 Sentinel 사례를 사용할 수 없습니다.",
  "The selected Sentinel case is unavailable.":
    "선택한 Sentinel 사례를 사용할 수 없습니다.",
  "Sentinel accepts text requests.": "Sentinel은 텍스트 요청을 받습니다.",
  "Use /sentinel-agent followed by a defensive investigation question with Sentinel model access enabled.":
    "Sentinel 모델 액세스를 켜고 /sentinel-agent 뒤에 방어 조사 질문을 입력하세요.",
  "Sentinel assessment stopped.": "Sentinel 평가를 중지했습니다.",
  "There is no active Sentinel assessment.":
    "실행 중인 Sentinel 평가가 없습니다.",
  "The assessment state did not change.": "평가 상태가 변경되지 않았습니다.",
  "Sentinel assessment paused.": "Sentinel 평가를 일시 중지했습니다.",
  "Sentinel assessment resumed.": "Sentinel 평가를 재개했습니다.",
  "There is no Sentinel assessment. Use `assessment start`.":
    "Sentinel 평가가 없습니다. `assessment start`를 사용하세요.",
  "Sentinel could not update the assessment. Check the current status and operator-published inputs.":
    "Sentinel이 평가를 업데이트하지 못했습니다. 현재 상태와 운영자가 게시한 입력을 확인하세요.",
  "Assessment history": "평가 기록",
  "Assessment observations": "평가 관찰 결과",
  "Sentinel investigation report": "Sentinel 조사 보고서",
  "Saved revision": "저장된 리비전",
  "Updated": "갱신 시각",
  "Goal completed": "목표 완료",
  "Completed goal": "완료된 목표",
  "Completion note": "완료 메모",
  "Stopped": "중지됨",
  "Paused": "일시 중지됨",
  "Active": "활성",
  "Assessment state": "평가 상태",
  "Operator goal": "운영자 목표",
  "Evidence revision": "증거 리비전",
  "Worker findings and control rechecks": "작업자 발견 사항 및 통제 재검증",
  "Control recheck": "통제 재검증",
  "Imported observations": "가져온 관찰 기록",
  "Findings, severities, and links reflect the source graph. A mitigation link alone does not establish that a control was deployed or verified.":
    "발견 사항, 심각도 및 링크는 원본 그래프를 반영합니다. 완화 조치 링크만으로는 통제가 배포되었거나 검증되었음을 입증할 수 없습니다.",
  "No graph snapshot was supplied.": "그래프 스냅샷이 제공되지 않았습니다.",
  "The imported graph contains no findings.":
    "가져온 그래프에 발견 사항이 없습니다.",
  "Finding ID": "발견 사항 ID",
  "Severity": "심각도",
  "Analyst disposition": "분석가 판정",
  "Finding category": "발견 사항 유형",
  "Remediation status": "개선 상태",
  "Withdrawn": "철회됨",
  "Reordered": "재정렬됨",
  "Reported severity": "보고된 심각도",
  "Source label": "원본 레이블",
  "Affected asset IDs": "영향을 받는 자산 ID",
  "Control verification changes": "통제 검증 변경 사항",
  "Earlier state": "이전 상태",
  "Current state": "현재 상태",
  "Recorded control verification": "기록된 통제 검증",
  "Control ID": "통제 ID",
  "Verified at": "검증 시각",
  "Valid until": "유효 기한",
  "pass": "통과",
  "fail": "실패",
  "stale": "만료",
  "unverified": "미검증",
  "Mitigation IDs": "완화 조치 ID",
  "Evidence IDs": "증거 ID",
  "None linked": "연결된 항목 없음",
  "Derived assessment observations": "평가에서 도출한 관찰 기록",
  "Task outcomes summarize the supplied evidence. A completed task or correlated alert does not verify an incident, exploitation, or attribution.":
    "작업 결과는 제공된 증거를 요약합니다. 작업 완료나 경보 간 상관관계만으로는 사고, 취약점 악용 또는 공격 주체를 확인할 수 없습니다.",
  "Task": "작업",
  "Worker": "작업자",
  "State": "상태",
  "Prerequisites": "선행 작업",
  "Required input or reason": "필수 입력 또는 사유",
  "No assessment results have been saved.": "저장된 평가 결과가 없습니다.",
  "Adaptive task observations": "적응형 작업의 관찰 기록",
  "Goal": "목표",
  "Task ID": "작업 ID",
  "Task kind": "작업 유형",
  "Prerequisite IDs": "선행 작업 ID",
  "Reported evidence IDs": "보고된 증거 ID",
  "Planner reason": "계획 수립 사유",
  "Model planner": "모델 기반 계획 수립기",
  "Attempt": "시도",
  "Model planning attempts": "모델 계획 수립 시도",
  "Finished": "종료",
  "Started": "시작",
  "Adaptive task transitions": "적응형 작업 상태 변경",
  "Adaptive worker notes": "적응형 작업자 메모",
  "Relationship sources": "관계 출처",
  "Reporting case": "보고 사례",
  "Original source endpoint": "원래 출발점",
  "Original destination endpoint": "원래 도착점",
  "Snapshot digest": "스냅샷 다이제스트",
  "Showing {count} of {total} relationship sources.":
    "관계 출처 {total}개 중 {count}개를 표시합니다.",
  "Operator finding reviews": "운영자 발견 사항 검토",
  "Operator incident reviews": "운영자 인시던트 검토",
  "Provenance": "출처 및 관계",
  "The saved links resolve to {nodes} graph records and {edges} relationships.":
    "저장된 링크는 그래프 레코드 {nodes}개와 관계 {edges}개를 가리킵니다.",
  "Unresolved references in this report total {count}.":
    "이 보고서에서 해소되지 않은 참조는 총 {count}개입니다.",
  "First {count} unresolved references shown.":
    "해소되지 않은 참조 중 처음 {count}개를 표시합니다.",
  "Review notes": "검토 메모",
  "These notes contain unverified review analysis and require independent corroboration.":
    "이 메모에는 검증되지 않은 분석이 포함되어 있으며 독립적인 확인이 필요합니다.",
  "No review notes were saved for this revision.":
    "이 리비전에 저장된 검토 메모가 없습니다.",
};

const zh: Record<ReportMessage, string> = {
  "Case hint": "案件提示",
  "Finding decision": "发现项处置",
  "Incident decision": "事件处置",
  "Incident inputs": "输入事件",
  "What would you like Sentinel to assess or review?": "你希望 Sentinel 评估或审查什么？",
  "Which service or asset should the assessment cover, and what do you want to find out?": "你希望评估哪个服务或资产，想了解什么？",
  "Start an assessment with this goal?": "是否以这个目标开始评估？",
  "Assessment request cancelled.": "评估请求已取消。",
  "Sentinel commands": "Sentinel 命令",
  "List ranked findings": "列出按优先级排序的发现项",
  "Show evidence and mitigation links": "显示证据与缓解措施的链接",
  "Show dependent assets": "显示依赖资产",
  "Walk linked graph records": "遍历关联图谱记录",
  "Find the shortest relationship path": "查找最短关系路径",
  "Trace saved assessment relationships": "追踪已保存的评估关系",
  "Search or inspect saved graph records": "搜索或检查已保存的图谱记录",
  "Coordinate an assessment": "协调评估",
  "Show or select the assessment case": "显示或选择评估案件",
  "Show session mode": "显示会话模式",
  "Return to normal chat": "返回普通聊天",
  "Sentinel mode is on.": "Sentinel 模式已开启。",
  "Sentinel mode is off.": "Sentinel 模式已关闭。",
  "Use /sentinel on, /sentinel off, or /sentinel status.":
    "请使用 /sentinel on、/sentinel off 或 /sentinel status。",
  "Enter a Sentinel command. Chat depth is 0–{depth}.":
    "请输入 Sentinel 命令。聊天中的查询深度为 0 至 {depth}。",
  "The requested Sentinel assessment revision is unavailable.":
    "请求的 Sentinel 评估修订版本不可用。",
  "The requested provenance node is unavailable.": "请求的溯源节点不可用。",
  "The requested Sentinel provenance or path endpoint is unavailable.":
    "请求的 Sentinel 溯源记录或路径端点不可用。",
  "The operator-managed Sentinel snapshot is unavailable or invalid.":
    "操作员管理的 Sentinel 快照不可用或无效。",
  "A requested graph endpoint is unavailable.": "请求的图谱端点不可用。",
  "The requested node is unavailable for that query.":
    "该查询无法使用请求的节点。",
  "The result exceeds the chat output limit. Use a smaller trace depth or the Sentinel CLI to view it.":
    "结果超出聊天输出上限。请降低追踪深度，或使用 Sentinel CLI 查看。",
  "Sentinel case: {caseId}.": "Sentinel 案件：{caseId}。",
  "Turn on Sentinel mode before choosing an assessment case.":
    "请先开启 Sentinel 模式，再选择评估案件。",
  "That Sentinel case is unavailable.": "该 Sentinel 案件不可用。",
  "The selected Sentinel case is unavailable.": "所选 Sentinel 案件不可用。",
  "Sentinel accepts text requests.": "Sentinel 接受文本请求。",
  "Use /sentinel-agent followed by a defensive investigation question with Sentinel model access enabled.":
    "启用 Sentinel 模型访问后，输入 /sentinel-agent，再附上防御调查问题。",
  "Sentinel assessment stopped.": "Sentinel 评估已停止。",
  "There is no active Sentinel assessment.": "当前没有活动的 Sentinel 评估。",
  "The assessment state did not change.": "评估状态未更改。",
  "Sentinel assessment paused.": "Sentinel 评估已暂停。",
  "Sentinel assessment resumed.": "Sentinel 评估已恢复。",
  "There is no Sentinel assessment. Use `assessment start`.":
    "当前没有 Sentinel 评估。请使用 `assessment start`。",
  "Sentinel could not update the assessment. Check the current status and operator-published inputs.":
    "Sentinel 无法更新评估。请检查当前状态和操作员发布的输入。",
  "Assessment history": "评估历史",
  "Assessment observations": "评估观察结果",
  "Sentinel investigation report": "Sentinel 调查报告",
  "Saved revision": "已保存的修订版本",
  "Updated": "更新时间",
  "Goal completed": "目标已完成",
  "Completed goal": "已完成的目标",
  "Completion note": "完成备注",
  "Stopped": "已停止",
  "Paused": "已暂停",
  "Active": "运行中",
  "Assessment state": "评估状态",
  "Operator goal": "操作员目标",
  "Evidence revision": "证据修订版本",
  "Worker findings and control rechecks": "工作代理发现与控制复核",
  "Control recheck": "控制复核",
  "Imported observations": "导入的观察记录",
  "Findings, severities, and links reflect the source graph. A mitigation link alone does not establish that a control was deployed or verified.":
    "发现项、严重程度和链接均来自源图谱。仅凭缓解措施的链接，无法证明相关控制已部署或经过验证。",
  "No graph snapshot was supplied.": "未提供图谱快照。",
  "The imported graph contains no findings.": "导入的图谱没有发现项。",
  "Finding ID": "发现项 ID",
  "Severity": "严重性",
  "Analyst disposition": "分析员处置",
  "Finding category": "发现项类别",
  "Remediation status": "修复状态",
  "Withdrawn": "已撤回",
  "Reordered": "已重新排序",
  "Reported severity": "报告的严重程度",
  "Source label": "源标签",
  "Affected asset IDs": "受影响资产 ID",
  "Control verification changes": "控制验证变更",
  "Earlier state": "先前状态",
  "Current state": "当前状态",
  "Recorded control verification": "已记录的控制验证",
  "Control ID": "控制 ID",
  "Verified at": "验证时间",
  "Valid until": "有效期至",
  "pass": "通过",
  "fail": "失败",
  "stale": "已过期",
  "unverified": "未验证",
  "Mitigation IDs": "缓解措施 ID",
  "Evidence IDs": "证据 ID",
  "None linked": "未建立链接",
  "Derived assessment observations": "评估得出的观察记录",
  "Task outcomes summarize the supplied evidence. A completed task or correlated alert does not verify an incident, exploitation, or attribution.":
    "任务结果概述了所提供的证据。任务完成或告警之间存在关联，均不能证实安全事件、漏洞利用或归因。",
  "Task": "任务",
  "Worker": "工作代理",
  "State": "状态",
  "Prerequisites": "前置任务",
  "Required input or reason": "所需输入或原因",
  "No assessment results have been saved.": "尚未保存任何评估结果。",
  "Adaptive task observations": "自适应任务的观察记录",
  "Goal": "目标",
  "Task ID": "任务 ID",
  "Task kind": "任务类型",
  "Prerequisite IDs": "前置任务 ID",
  "Reported evidence IDs": "报告的证据 ID",
  "Planner reason": "规划依据",
  "Model planner": "模型规划器",
  "Attempt": "尝试",
  "Model planning attempts": "模型规划尝试",
  "Finished": "结束",
  "Started": "开始",
  "Adaptive task transitions": "自适应任务状态变化",
  "Adaptive worker notes": "自适应工作代理备注",
  "Relationship sources": "关系来源",
  "Reporting case": "报告案例",
  "Original source endpoint": "原始源端点",
  "Original destination endpoint": "原始目标端点",
  "Snapshot digest": "快照摘要",
  "Showing {count} of {total} relationship sources.":
    "显示 {total} 个关系来源中的 {count} 个。",
  "Operator finding reviews": "操作员发现项审查",
  "Operator incident reviews": "操作员事件审查",
  "Provenance": "来源与关系",
  "The saved links resolve to {nodes} graph records and {edges} relationships.":
    "已保存的链接指向 {nodes} 条图谱记录和 {edges} 条关系。",
  "Unresolved references in this report total {count}.":
    "本报告共有 {count} 个无法解析的引用。",
  "First {count} unresolved references shown.":
    "仅显示前 {count} 个无法解析的引用。",
  "Review notes": "审查备注",
  "These notes contain unverified review analysis and require independent corroboration.":
    "这些备注包含未经验证的分析，需要独立核实。",
  "No review notes were saved for this revision.":
    "此修订版本没有保存任何审查备注。",
};

const ja: Record<ReportMessage, string> = {
  "Case hint": "ケースのヒント",
  "Finding decision": "検出事項の判定",
  "Incident decision": "インシデントの判定",
  "Incident inputs": "入力インシデント",
  "What would you like Sentinel to assess or review?": "Sentinel に何を評価または確認してほしいですか？",
  "Which service or asset should the assessment cover, and what do you want to find out?": "どのサービスや資産を評価し、何を確認したいですか？",
  "Start an assessment with this goal?": "この目標で評価を開始しますか？",
  "Assessment request cancelled.": "評価の依頼をキャンセルしました。",
  "Sentinel commands": "Sentinel コマンド",
  "List ranked findings": "優先順位順に検出事項を表示",
  "Show evidence and mitigation links": "証拠と緩和策のリンクを表示",
  "Show dependent assets": "依存する資産を表示",
  "Walk linked graph records": "リンクされたグラフの記録をたどる",
  "Find the shortest relationship path": "最短の関係パスを検索",
  "Trace saved assessment relationships": "保存済み評価の関係を追跡",
  "Search or inspect saved graph records":
    "保存済みグラフの記録を検索または確認",
  "Coordinate an assessment": "評価を調整",
  "Show or select the assessment case": "評価ケースを表示または選択",
  "Show session mode": "セッションモードを表示",
  "Return to normal chat": "通常のチャットに戻る",
  "Sentinel mode is on.": "Sentinel モードはオンです。",
  "Sentinel mode is off.": "Sentinel モードはオフです。",
  "Use /sentinel on, /sentinel off, or /sentinel status.":
    "/sentinel on、/sentinel off、/sentinel status のいずれかを実行してください。",
  "Enter a Sentinel command. Chat depth is 0–{depth}.":
    "Sentinel コマンドを入力してください。チャットで指定できる深さは 0〜{depth} です。",
  "The requested Sentinel assessment revision is unavailable.":
    "指定された Sentinel 評価のリビジョンは利用できません。",
  "The requested provenance node is unavailable.":
    "指定された来歴ノードは利用できません。",
  "The requested Sentinel provenance or path endpoint is unavailable.":
    "指定された Sentinel の来歴またはパスの端点は利用できません。",
  "The operator-managed Sentinel snapshot is unavailable or invalid.":
    "オペレーターが管理する Sentinel スナップショットは利用できないか、無効です。",
  "A requested graph endpoint is unavailable.":
    "指定されたグラフの端点は利用できません。",
  "The requested node is unavailable for that query.":
    "指定されたノードはこのクエリで利用できません。",
  "The result exceeds the chat output limit. Use a smaller trace depth or the Sentinel CLI to view it.":
    "結果がチャットの出力上限を超えています。追跡の深さを減らすか、Sentinel CLI で確認してください。",
  "Sentinel case: {caseId}.": "Sentinel ケース：{caseId}。",
  "Turn on Sentinel mode before choosing an assessment case.":
    "評価ケースを選択するには Sentinel モードをオンにしてください。",
  "That Sentinel case is unavailable.":
    "その Sentinel ケースは利用できません。",
  "The selected Sentinel case is unavailable.":
    "選択した Sentinel ケースは利用できません。",
  "Sentinel accepts text requests.":
    "Sentinel はテキストでのリクエストを受け付けます。",
  "Use /sentinel-agent followed by a defensive investigation question with Sentinel model access enabled.":
    "Sentinel のモデルアクセスを有効にし、/sentinel-agent の後に防御調査の質問を入力してください。",
  "Sentinel assessment stopped.": "Sentinel の評価を停止しました。",
  "There is no active Sentinel assessment.":
    "実行中の Sentinel 評価はありません。",
  "The assessment state did not change.": "評価の状態は変わりませんでした。",
  "Sentinel assessment paused.": "Sentinel の評価を一時停止しました。",
  "Sentinel assessment resumed.": "Sentinel の評価を再開しました。",
  "There is no Sentinel assessment. Use `assessment start`.":
    "Sentinel の評価がありません。`assessment start` を実行してください。",
  "Sentinel could not update the assessment. Check the current status and operator-published inputs.":
    "Sentinel は評価を更新できませんでした。現在の状態とオペレーターが公開した入力を確認してください。",
  "Assessment history": "評価履歴",
  "Assessment observations": "評価の観察結果",
  "Sentinel investigation report": "Sentinel 調査レポート",
  "Saved revision": "保存済みリビジョン",
  "Updated": "更新日時",
  "Goal completed": "目標達成",
  "Completed goal": "達成した目標",
  "Completion note": "完了メモ",
  "Stopped": "停止済み",
  "Paused": "一時停止中",
  "Active": "稼働中",
  "Assessment state": "評価状態",
  "Operator goal": "オペレーターの目標",
  "Evidence revision": "証拠のリビジョン",
  "Worker findings and control rechecks": "ワーカーの検出事項と対策の再確認",
  "Control recheck": "対策の再確認",
  "Imported observations": "取り込んだ観察記録",
  "Findings, severities, and links reflect the source graph. A mitigation link alone does not establish that a control was deployed or verified.":
    "検出事項、重大度、リンクは元のグラフに基づきます。緩和策へのリンクだけでは、対策の導入や検証を確認できません。",
  "No graph snapshot was supplied.":
    "グラフのスナップショットは提供されていません。",
  "The imported graph contains no findings.":
    "取り込んだグラフに検出事項はありません。",
  "Finding ID": "検出事項 ID",
  "Severity": "重大度",
  "Analyst disposition": "分析担当者の判定",
  "Finding category": "検出事項の分類",
  "Remediation status": "修復状態",
  "Withdrawn": "取り下げ済み",
  "Reordered": "並べ替え済み",
  "Reported severity": "報告された重大度",
  "Source label": "元のラベル",
  "Affected asset IDs": "影響を受ける資産の ID",
  "Control verification changes": "コントロール検証の変更",
  "Earlier state": "以前の状態",
  "Current state": "現在の状態",
  "Recorded control verification": "記録されたコントロール検証",
  "Control ID": "コントロール ID",
  "Verified at": "検証日時",
  "Valid until": "有効期限",
  "pass": "合格",
  "fail": "不合格",
  "stale": "期限切れ",
  "unverified": "未検証",
  "Mitigation IDs": "緩和策 ID",
  "Evidence IDs": "証拠 ID",
  "None linked": "リンクなし",
  "Derived assessment observations": "評価から導いた観察記録",
  "Task outcomes summarize the supplied evidence. A completed task or correlated alert does not verify an incident, exploitation, or attribution.":
    "タスクの結果は、提供された証拠の要約です。タスクの完了やアラートの相関だけでは、インシデント、脆弱性の悪用、攻撃主体の特定は確認できません。",
  "Task": "タスク",
  "Worker": "ワーカー",
  "State": "状態",
  "Prerequisites": "前提タスク",
  "Required input or reason": "必要な入力または理由",
  "No assessment results have been saved.": "保存済みの評価結果はありません。",
  "Adaptive task observations": "適応型タスクの観察記録",
  "Goal": "目標",
  "Task ID": "タスク ID",
  "Task kind": "タスクの種類",
  "Prerequisite IDs": "前提タスク ID",
  "Reported evidence IDs": "報告された証拠 ID",
  "Planner reason": "計画の理由",
  "Model planner": "モデルプランナー",
  "Attempt": "試行",
  "Model planning attempts": "モデルによる計画の試行",
  "Finished": "終了",
  "Started": "開始",
  "Adaptive task transitions": "適応型タスクの状態遷移",
  "Adaptive worker notes": "適応型ワーカーのメモ",
  "Relationship sources": "関係の出典",
  "Reporting case": "報告ケース",
  "Original source endpoint": "元の送信元",
  "Original destination endpoint": "元の送信先",
  "Snapshot digest": "スナップショットのダイジェスト",
  "Showing {count} of {total} relationship sources.":
    "関係の出典 {total} 件のうち {count} 件を表示しています。",
  "Operator finding reviews": "オペレーターによる検出事項レビュー",
  "Operator incident reviews": "オペレーターによるインシデントレビュー",
  "Provenance": "出所と関連",
  "The saved links resolve to {nodes} graph records and {edges} relationships.":
    "保存されたリンクはグラフ内の {nodes} 件のレコードと {edges} 件の関係を参照しています。",
  "Unresolved references in this report total {count}.":
    "このレポートには未解決の参照が {count} 件あります。",
  "First {count} unresolved references shown.":
    "未解決の参照のうち先頭の {count} 件を表示しています。",
  "Review notes": "レビューメモ",
  "These notes contain unverified review analysis and require independent corroboration.":
    "これらのメモには未検証の分析が含まれており、独立した裏付けが必要です。",
  "No review notes were saved for this revision.":
    "このリビジョンには保存済みのレビューメモがありません。",
};

const catalogs = { es: spanish, ko, zh, ja };
export type SentinelReportLanguage = "en" | keyof typeof catalogs;

export function isSentinelReportLanguage(
  value: unknown,
): value is SentinelReportLanguage {
  return value === "en" ||
    (typeof value === "string" && Object.hasOwn(catalogs, value));
}

export function sentinelReportText(language: SentinelReportLanguage) {
  return (
    message: ReportMessage,
    counts: Readonly<Record<string, string | number>> = {},
  ) =>
    (language === "en" ? message : catalogs[language][message]).replace(
      /\{(\w+)\}/g,
      (placeholder, key) =>
        Object.hasOwn(counts, key) ? String(counts[key]) : placeholder,
    );
}
