import {createSettingsCache} from './settings-cache';
import { randomId } from './random-id';
import { trace, clearTrace } from './telemetry';
import type { AudioChunk } from './model';
import { pcmBase64, pcmBytes } from './audio/pcm';
let binaryAudio = false;
export function setAudioTransport(value?: string) { binaryAudio = value === 'pcm-v1'; }
let csrf = '', authGeneration = 0;
export const setCsrf = (token: string) => { if (csrf !== token) { if (csrf) clearTrace(); authGeneration++; } csrf = token; };
export const getAuthGeneration = () => authGeneration;
const messages: Record<string, string> = {
  storage_not_ready: '数据仍在整理，请稍后重试。', invalid_connector_request:'连接请求格式无效，请刷新后重试。', connector_not_found:'该连接尚未启用。', connector_unavailable:'连接暂不可用，请检查配置。', connector_operation_unsupported:'此连接不支持该操作。', connector_task_mismatch:'该任务不属于当前连接。', invalid_knowledge_question:'请输入 2–1000 字的具体问题。', knowledge_query_too_broad:'请加入项目名、决策或负责人等具体关键词。', agent_knowledge_changed:'知识依据已更新，请重新提问。', invalid_knowledge_query: '搜索条件无效，请缩短关键词后重试。', knowledge_retracted: '原文或纪要已修订，请刷新后查看新条目。', knowledge_revision_conflict: '该条目已在其他窗口更新，请刷新后再确认。', knowledge_not_found: '条目已失效或不在当前目录中，请刷新。', invalid_knowledge_review: '请选择有效的确认状态。', invalid_minutes_terms: '术语缺少有效的原文依据，请重新整理。', invalid_model_roles: '任务模型选择无效，请检查模型 ID。',
  invalid_model_role: '不支持这个模型用途。',
  invalid_history_query:'记录分页信息无效，请刷新后重试。',
  builtin_skill_validation_failed:'内置 Skill 样例未通过或回执已过期，请使用验证通过的版本。',
  pi_minutes_round_limit:'本轮整理超过工具处理轮次，已保留转录，请稍后重试。',
  provider_http_504:'模型服务响应超时，已保存内容可稍后继续处理。',
  git_repository_empty:'仓库尚未初始化，请先创建默认分支，再使用合并请求同步。',
  git_default_branch_missing:'仓库默认分支不存在，请在 GitLab 中修正默认分支后重试。',
  git_mapping_invalid:'请为每个 Workspace 选择当前分组中可见的目标仓库。',
  git_mapping_duplicate:'同一个 Workspace 只能绑定一个目标仓库，请移除重复映射。',
  git_alias_invalid:'请填写至少 3 个字符的项目别名，并选择目标仓库。',
  git_directory_invalid:'归档目录无效，请使用类似 docs/meetings 的相对目录。',
  git_timezone_invalid:'时区设置无效，请重新选择时区。',
  agent_input_too_large:'所选内容过多，请分批选择后重试。',
  agent_timeout:'整理用时较长，已有内容保留，请稍后重试。',
  invalid_agent_output:'整理结果暂时无法核对，请重试。',
  agent_model_changed:'模型配置已变更，请按当前配置重新确认运行。',
  agent_child_failed:'分段提炼未完成，可查看任务过程后重试。',
  agent_budget_exceeded:'任务预估超过已设置预算，请缩小会议范围或调整预算。',
  agent_pricing_unavailable:'当前模型未配置单价，无法核算已启用的任务预算。',
  llm_stream_failed:'模型流式响应中断，自动重试后仍未完成，请检查模型网关。',
  llm_stream_incomplete:'模型响应未完整结束，转录已保留，可重新整理。',
  llm_connection_failed:'无法连接模型服务，请检查 API 地址与网络。',
  llm_response_too_large:'模型响应超过处理上限，请缩小任务范围。',
  external_write_unknown:'外部写入结果不确定，请先核对远端结果后再继续。',
  context_length_exceeded:'上下文仍超过模型上限，已尝试压缩；请核对模型的实际窗口。',
  provider_tools_unsupported:'模型服务不支持当前工具参数，请核对连接配置。',
  agent_runtime_interrupted:'任务连续中断，已停止自动重启；可核对进展后继续。',
  agent_failed:'整理未完成，请稍后重试。',

  git_target_unclear:'标题没有明确项目或场地，且未绑定指定 Workspace，已暂停同步。',
  git_target_conflict:'标题匹配多个项目，或与 Workspace 目标冲突，请确认归属。',
  git_target_unavailable:'目标项目不可见或已移出 root 分组，已停止同步。',
  git_target_changed:'root 分组或目标项目已变化，请重新检查。',
  git_rule_changed:'同步设置已变更，请检查范围后重新发起。',
  git_source_changed:'纪要或归属已变化，请检查新版本后重新发起。',
  git_source_unavailable:'会议已删除或过期，已停止后续同步。',
  git_write_forbidden:'当前凭据没有仓库写入权限，请更新连接后重试。',
  git_result_unknown:'远端结果待核对；重试时会先查询已有提交和合并请求。',
  git_write_conflict:'远端文件或分支有冲突，已停止写入，请核对仓库。',
  git_archive_exists:'归档路径已有文件，为保留人工内容已停止写入。',
  git_agent_failed:'Agent 整理未完成，请检查模型、Skill 和 MCP 后重试。',
  git_agent_timeout:'整理超过本次时限，已有进度保留，请重试。',
  git_model_changed:'模型配置已变化，请重新检查后发起同步。',
  git_rate_limited:'GitLab 请求频率受限，请稍后重试。',
  git_sync_failed:'Git 同步未完成，已有进度保留，请查看任务后重试。',
  invalid_git_sync:'请检查 root 分组、归档目录、Workspace 映射和别名配置。',
  git_confirmation_required:'请先确认纪要发送范围及所选 MCP 的查询授权。',
  git_direct_confirmation_required:'请单独确认向项目默认分支直接提交的权限。',
  git_access_denied:'无法读取 GitLab，请检查 root 分组和令牌 API 读取权限。',
  git_access_failed:'无法读取 GitLab 项目或分支，请检查地址、权限和网络。',
  git_sync_unavailable:'Git 同步运行时暂不可用，请重启应用后重试。',
  git_not_configured:'请先保存并开启 Git 同步规则。',
  git_minutes_not_ready:'请等待最终纪要与转录整理完成后同步。',
  git_archive_too_large:'归档内容超过本次大小限制，请关闭引用原文或精简笔记后重试。',
  git_invalid_response:'GitLab 返回的项目或分页信息无效，请检查服务后重试。',
  git_catalog_limit:'当前连接的旧版服务限制项目数量，请升级服务或选择具体子分组。',
  pi_minutes_failed:'纪要引擎未完成本次生成，已有纪要保留，请重试。',
  feishu_automation_changed:'自动导出设置已变更，本次任务已停止后续写入。',
  invalid_feishu_automation:'自动导出设置无效，请重新检查。',
  invalid_skill_source:'请检查仓库平台、HTTPS 地址、目录和版本；目录不能包含上级路径。',
  skill_collection_too_large: '集合内容过多，请分批安装或减少选择。',
  skill_directory_required:'请选择包含 SKILL.md 的具体 Skill 目录。',
  invalid_remote_skill:'Skill 格式或大小不支持：需要 name/description 元数据，正文与直接 Markdown 引用合计最多 40000 字符。',
  skill_access_denied:'无法访问仓库，请检查地址、分支，以及令牌是否具有该仓库的 API 读取权限。',invalid_skill_token:'访问令牌格式无效，请重新填写。',skill_download_failed:'无法读取仓库 Skill，请检查仓库、目录、版本、令牌权限及网络。',
  extension_confirmation_required:'请先核对来源、版本和权限，再确认安装。',
  extension_version_changed:'扩展版本或权限已变更，请重新选择并确认任务。',
  extension_disabled:'所选扩展已停用，请启用或重新选择。', extension_not_found:'扩展已移除或不属于当前账户。',
  invalid_extension_scope:'最多选择 3 个远程插件，请重新检查范围。',
  mcp_scope_required:'请确认本次远程工具及文字发送范围。',
  mcp_readonly_tools_required:'请至少选择一个服务声明为只读的工具。',
  invalid_mcp_config:'MCP 配置无效，请检查名称、HTTPS 地址和凭据。',
  mcp_connection_failed:'无法连接 MCP 服务，请检查地址、凭据和服务状态。',
  mcp_protocol_unsupported:'此 MCP 协议版本暂不支持。', invalid_mcp_response:'MCP 服务返回了无效的协议响应。',
  mcp_tool_limit:'MCP 工具清单过大或名称重复，未启用。', mcp_tool_failed:'远程工具未完成调用，请检查服务。',
  mcp_result_too_large:'远程工具结果为空或过大，未送入后续分析。',
  invalid_remote_url:'请使用不含账号密码的公开 HTTPS 服务地址。',
  remote_address_rejected:'服务地址指向本地、内网或保留网络，未连接。',
  remote_redirect_rejected:'服务返回了重定向，请填写最终 HTTPS 地址。',
  remote_unavailable:'远程服务暂时不可用，请稍后重试。',remote_response_too_large:'远程响应超过大小限制，已停止读取。',

  feishu_connection_failed:'SDK 长连接未建立，请检查应用凭据、网络及飞书后台的长连接配置。',
  invalid_feishu_config:'飞书配置无效，请检查企业自建应用的 App ID 和 App Secret。',
  invalid_feishu_member:'请填写有效的成员飞书邮箱。',
  invalid_feishu_destination:'成员云文档与文件夹只能选择一种导出位置。',
  invalid_feishu_folder:'请填写飞书文件夹链接或有效的文件夹 token。',
  feishu_not_configured:'请先配置飞书应用。', feishu_not_connected:'请先连接飞书。',
  feishu_callback_busy:'授权回调端口不可用，请关闭其他授权窗口或修改回调端口。',
  feishu_permission_required:'飞书权限不足，请检查应用已发布的应用权限及目标目录权限。',
  feishu_request_rejected:'飞书拒绝了请求，请检查应用配置、应用权限及目标位置。',
  feishu_rate_limited:'飞书请求过于频繁，请稍后重试。', feishu_unavailable:'暂时无法连接飞书，请稍后重试。',
  feishu_preview_stale:'纪要或笔记已变更，请返回重新预览并确认。',
  feishu_document_too_large:'内容超过单次飞书导出范围，请缩小纪要范围。',
  feishu_unsupported_content:'此内容包含暂不支持的素材，请先使用 Markdown 导出。',
  feishu_write_unknown:'飞书写入结果待核对，请先检查目标位置，避免重复创建。',
  feishu_interrupted:'上次导出被中断，请先到飞书核对已有文档。',
  feishu_verification_failed:'飞书文档核对未完成，请到飞书检查。',
  feishu_confirmation_required:'请先确认导出内容和目标位置。',
  feishu_invalid_blocks:'飞书返回的文档结构无法完整写入，未继续创建。',
  feishu_invalid_response:'飞书返回了无法识别的响应，请重新连接后重试。',
  feishu_export_limit:'今天的导出次数已达上限，请稍后再试。',
  empty_minutes: '本轮未提取到可整理的内容，已有纪要保留，可稍后重新整理。',
  invalid_minutes_topics: '纪要主题结构未通过校验，已有内容保留，可重新整理。',
  minutes_without_new_evidence: '本轮纪要未包含有效的新内容，已有纪要保留，可重新整理。',
  invalid_translation_provider: '请选择自动、当前文字模型或豆包 Seed 翻译。',
  invalid_vocabulary: '词表格式无效：每集最多 12000 字符，两集合计最多 200 条，每项最多 50 字、8 个别名。', vocabulary_revision_conflict: '词表已变更，请重新打开设置或检查纠错后重试。', invalid_correction: '纠错候选与当前词表或原文不一致，请重新检查。', invalid_corrections: '模型返回的候选不符合原文或词表，未修改转录。', invalid_recognition_language: '识别语言无效，请重新选择。', recognition_language_busy: '请暂停录音并等待当前音频处理完成后切换识别语言。',

  invalid_llm_reasoning_effort: '推理强度无效，请在模型设置中重新选择。',
  voiceprint_library_changed: '声纹库已更新，请关闭窗口后重新选择。', invalid_search_query: '搜索内容无效，请使用不超过 200 字的关键词。', invalid_voiceprint_source: '请选择有效的音频发言片段。', invalid_voiceprint_name: '请填写不超过 80 字的发言人名称。', voiceprint_recognition_required: '请先启用该人物的跨会议识别。', voiceprint_consent_required: '保存前需要确认发言人已同意。', voiceprint_source_changed: '发言片段已更新，请关闭窗口后重新选择。', voiceprint_audio_unavailable: '这段声音不可用于声纹，请选择没有重叠发言且仍保留原音的片段。', voiceprint_clip_duration: '请选择 2–30 秒的独立发言片段。', voiceprint_unavailable: '本地声纹模型尚未准备好，请检查本地模型资源。', invalid_voiceprint_scope: '请进入一个工作空间后管理声纹。', voiceprint_not_found: '声纹已删除或不属于当前工作空间。', voiceprint_limit: '当前工作空间的声纹数量已达上限，请先删除不再使用的声音。', voiceprint_request_conflict: '保存请求已变更，请关闭窗口后重试。', voiceprint_storage_invalid: '声纹数据校验失败，请删除该条目后重新加入。',
  local_asr_assets_missing: '本地模型未安装或资源缺失。请选择云端转录服务，或重新安装并勾选本地模型。已保存的录音不受影响。',
  local_asr_assets_invalid: '本地语音模型校验未通过，请重新安装完整安装包后重试。已保存的录音不受影响。',
  local_asr_unavailable: '本地转录引擎已中断，可重新处理。录音已保留，应用会自动重新启动引擎。',
  local_asr_timeout: '本地转录处理超时，可稍后重新处理。录音已保留。',
  local_asr_inference_failed: '本地模型未能处理这段音频，可重新处理。录音已保留。',
  local_asr_invalid_response: '本地转录引擎返回异常，可重新处理。录音已保留。',
  local_asr_shutdown: '应用正在退出，未完成转录将在下次启动后继续。',
  invalid_proxy_config: '代理配置无效，请检查连接方式和认证信息。',
  invalid_proxy_url: '请填写 HTTP、HTTPS 或 SOCKS5 代理地址，认证信息请填在下方。',
  system_proxy_unavailable: '系统代理暂不可用，请检查系统网络设置或改用自定义代理。',
  system_proxy_autodiscovery_unsupported: '系统使用自动发现代理，请改用自定义代理。',
  funasr_not_configured: '请在设置中填写 FunASR 转录地址和识别模型。',
  funasr_service_unavailable: 'FunASR 服务暂不可用，请先启动本机服务或检查私有服务连接，再重新处理。录音已保留。',
  funasr_credentials_rejected: 'FunASR 服务拒绝了密钥，请检查服务认证配置。',
  funasr_endpoint_unavailable: 'FunASR 转录接口不存在，请使用完整的 /v1/audio/transcriptions 地址。',
  funasr_compatible_endpoint_required: 'FunASR 需要兼容转录地址，路径以 /v1/audio/transcriptions 结尾。',
  invalid_funasr_response: 'FunASR 未返回有效转录，请检查服务和模型版本。录音已保留。',
  invalid_funasr_audio: '转录音频格式异常，录音已保留，请重新处理。',
  doubao_asr_45000292: '豆包语音识别配额超限，请在语音服务控制台检查额度后重试（45000292）。',
  service_unavailable: '记录服务暂时不可用，正在尝试恢复连接。',
  invalid_response: '记录服务返回不完整，操作结果尚未确认，请恢复连接后检查。',
  translation_not_configured: '请在设置中配置文字模型或豆包翻译连接。',
  translation_connection_failed: '翻译连接失败，请检查翻译服务地址后重试。',
  translation_credentials_rejected: '翻译密钥被拒绝，请核对对应服务。',
  translation_incomplete: '翻译未完整返回，原文已保留，可重试。',
  invalid_translation: '翻译结果不可用，原文已保留，可重试。',
  invalid_workspace: '工作空间名称需为 1 至 80 个字，说明最多 240 个字。',
  workspace_not_found: '工作空间不存在或当前账户无权访问。',
  workspace_limit: '最多创建 50 个工作空间，请使用已有工作空间。',
  invalid_record_selection: '请选择 1 至 200 场可归档会议。',
  archive_recording: '请先暂停或结束录音，再归档这场会议。',
  workspace_no_completed_transcript: '当前范围尚无已结束且有转录内容的会议。',
  analysis_run_conflict: '分析任务已变化，请刷新后重试。',
  record_completed: '本场会议已结束，请开启新会议。',
  pause_audio_pending: '上一段音频仍在补传，完成后即可继续本场会议。',
  capture_not_recording: '当前没有可暂停的录音。',
  download_failed: '下载失败，请检查登录状态和网络后重试。',
  doubao_credentials_required: '请在设置中配置豆包语音密钥。',
  doubao_http_401: '豆包语音鉴权失败，请核对语音 API Key 或旧版双密钥。',
  doubao_http_403: '豆包语音资源无权限，请核对开通状态与资源 ID。',
  doubao_completion_timeout: '豆包未在时限内返回最终转录，音频已保留待重试。',
  doubao_incomplete_session: '转录连接提前结束，未把临时文字作为最终结果。',
  provider_model_unavailable: '模型不存在或当前密钥无访问权限，请填写已开通的模型 / ep- 接入点 ID。',
  provider_credentials_rejected: '模型密钥被拒绝，请核对对应平台与区域。',
  provider_rate_limited: '模型服务限流或配额不足，请稍后重试。',
  provider_budget_exceeded: '模型服务额度已用完，请联系管理员提高额度或更换有额度的密钥。',
  llm_endpoint_not_api: '模型服务返回了网页，请在设置中填写完整的模型 API 地址后重新整理。',
  llm_timeout: '模型整理超过处理时限，转录已保留，可稍后重新整理或使用更快的模型。',
  invalid_llm_response: '模型未返回有效的 JSON 结果，请检查模型与协议后重新整理。',
  configuration_admin_required: '当前账户无权修改服务配置，请联系维护者。',
  invalid_meeting_automation: '请至少选择浏览器或飞书作为联动目标。',
  invalid_provider_url: '地址格式不正确。语音使用 wss://，纪要使用 https://。',
  invalid_learning_service_config: '请同时填写 SSH 主机和远端绝对目录，或将两项都留空。',
  encrypted_share_check_required: '请完成人机校验，然后重试刚才的分享操作。', encrypted_share_unavailable: '加密分享服务暂不可用，请保留当前页面并重试。',
  encrypted_share_missing: '分享服务尚未确认撤销，请保留本机数据并稍后重试。',
  encrypted_share_limit: '分享服务已达临时限额，请稍后重试。',
  encrypted_share_conflict: '分享请求已变化，请重新选择范围并确认。',
  encrypted_share_too_large: '所选内容超过加密分享的 700 KiB 限额，请缩小范围或导出 HTML。',
  share_confirmation_required: '请先确认分享内容范围。',
  share_content_changed: '会议内容已变化，请核对完整预览后重新确认。旧的未完成分享可先撤销，再创建新链接。',
  invalid_asr_hotwords: '术语总长最多 100 字，每词最多 50 字，请精简后重试。',

  account_factor_unavailable: '双重验证暂不可用。',
  account_factor_required: '请输入验证器代码或备用码。',
  account_factor_invalid: '代码有误、已使用或已过期，请重试。',
  account_factor_setup_expired: '设置已过期，请重新扫码。',
  account_recent_login_required: '请重新登录后再修改双重验证。',
  account_device_unavailable: '无法移除当前设备，请使用退出账号。',
  login_required: '请先登录。', invalid_credentials: '邮箱或密码不正确。', password_length_10_128: '密码需要 10 至 128 个字符。',
  already_exists: '该邮箱已注册，请登录。', invalid_email: '请输入有效的邮箱。',
  sync_legacy_history: '资料库有历史数据或正在连接。请先从恢复入口解锁，再升级账号。',
  account_legacy: '这是旧账号，可继续登录并在个人中心升级。',
  account_challenge_expired: '本次验证已过期，请重试。',
  account_changed: '账号状态已变化，请重新登录。',
  account_already_upgraded: '账号已经升级，请用新密码登录。',
  account_message_invalid: '账号验证没有完成，请重试。',
  asr_not_configured: '尚未配置语音识别服务。', minutes_not_configured: '尚未配置纪要模型，请联系服务维护者。',
  record_not_finalized: '音频仍在补传或转录，请等待处理完成。', empty_transcript: '还没有可总结的转录。',
  notes_revision_conflict: '笔记已有更新，请保留当前内容并重新载入后合并。', minutes_revision_conflict: '纪要已有更新，请重新载入后合并。',
  segment_revision_conflict: '这段转录已有更新，请重新载入后合并。', realtime_audio_consent_required: '请在整理设置中明确开启音频直接理解，授权本场音频发送到所选纪要模型。', doubao_audio_not_configured: '请配置豆包 Responses 地址、模型和密钥。', doubao_audio_requires_responses: '豆包音频模式需要选择 Responses 协议。', audio_minutes_audio_unavailable: '本次片段的原音已不可用，不能生成音频纪要。', audio_minutes_window_limit: '音频窗口超出处理范围，请缩小整理范围后重试。', audio_minutes_invalid_pcm: '原音数据不完整，请检查录音上传。', invalid_audio_backup_settings:'请选择有效的音频备份清理时长。',invalid_audio_backup_directory:'请选择应用数据目录以外的有效文件夹。',audio_backup_directory_unwritable:'无法写入所选目录，请检查权限或磁盘连接。',audio_backup_path_conflict:'所选备份目录属于其他安装或包含未知文件，请选择另一目录。', realtime_not_configured: '请先配置 OpenAI Realtime 地址、模型和密钥。', realtime_connection_failed: 'Realtime 连接失败，转录仍独立进行。', realtime_connection_closed: 'Realtime 连接中断，将从本机音频恢复。', realtime_provider_error: 'Realtime 服务拒绝了请求，请核对服务地址、模型和权限。', realtime_timeout: 'Realtime 请求超时，请稍后重试。', realtime_audio_unavailable: 'Realtime 需要的原音已不可用，可切回转录后整理。', invalid_realtime_response: 'Realtime 返回的内容无法校验，请重试。', realtime_response_incomplete: 'Realtime 响应未完成，请重试。', record_chunk_limit: '本次会议的音频片段已达到资源上限，请结束后新建会议。', record_duration_limit: '旧版服务仍有音频时长限制，请升级服务后继续。',
  screenshot_session_ended: '录制已暂停或结束，截屏已停止。',
  invalid_screenshot: '这张会议截图无法读取。',
  csrf_required: '登录状态已变化，请重新登录。', session_expired: '登录已过期，请重新登录。', login_rate_limited: '尝试过于频繁，请一分钟后重试。',
  temporary_audio_expired: '临时音频已超过 24 小时保存期，请重新导入原音。', audio_identity_conflict: '音频身份发生冲突，已保留本地数据，请导出并联系维护者。', share_expired_or_revoked: '分享已过期或被撤销。',
  minutes_unavailable: '还没有已保存的会议纪要，请生成后再导出。',
  invalid_asr_context: '识别场景背景最多 400 字，请移除控制字符。',
  asr_context_requires_second_pass: '识别场景背景需要 bigmodel_async 二遍接口；切换接口前请清空背景。'
};
export class ApiError extends Error { constructor(public code: string, public status: number, options?: ErrorOptions) { super(messages[code] || `操作未完成（${code}）`, options); } }
const settingsCache=createSettingsCache(getAuthGeneration);
export async function api<T>(path:string,method='GET',body?:unknown,signal?:AbortSignal):Promise<T>{
 const cached=['/settings/providers','/settings/audio-backup'].includes(path);
 if(method==='GET'&&cached)return settingsCache.read(path,()=>requestApi<T>(path,method,body),signal);
 if(method!=='GET'&&path.startsWith('/settings/'))settingsCache.invalidate();
 try{return await requestApi<T>(path,method,body,signal);}finally{if(method!=='GET'&&path.startsWith('/settings/'))settingsCache.invalidate();}
}
async function requestApi<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
  return request<T>(path, method, body === undefined ? undefined : JSON.stringify(body), { 'Content-Type': 'application/json' }, signal);
}
export async function uploadAudio<T>(path: string, chunk: AudioChunk, signal?:AbortSignal): Promise<T> {
  if (!binaryAudio) return api<T>(path, 'POST', {...chunk,pcm:pcmBase64(chunk.pcm)},signal);
  const { pcm, ...metadata } = chunk;
  const bytes = pcmBytes(pcm);
  return request<T>(path, 'POST', bytes, { 'Content-Type': 'application/octet-stream', 'X-Record-Audio': JSON.stringify(metadata) },signal);
}
function mobileDeviceHeaders(path: string) {
  if (typeof navigator === 'undefined' ||
      !/^\/(?:auth\/(?:account|login|register)|bootstrap|private-sync\/(?:mobile-session|devices))$/.test(path)) return {};
  const platform = /\bLingJi-(Android|iOS)(?:\/|\s|$)/.exec(navigator.userAgent)?.[1];
  if (!platform || typeof localStorage === 'undefined') return {};
  try {
    const key = 'lingji:installation:' + platform;
    const id = localStorage.getItem(key) || randomId();
    localStorage.setItem(key, id);
    const metadata = (globalThis as typeof globalThis & { lingjiDevice?: { name: string; version: string } }).lingjiDevice;
    return {
      'X-LingJi-Device-ID': id,
      ...(metadata?.name ? { 'X-LingJi-Device-Name': encodeURIComponent([...metadata.name].slice(0, 80).join('')) } : {}),
      ...(metadata?.version ? { 'X-LingJi-Device-OS': encodeURIComponent(metadata.version) } : {}),
    };
  } catch { return {}; }
}
async function request<T>(path: string, method: string, body: BodyInit | undefined, headers: Record<string, string>, signal?: AbortSignal): Promise<T> {
  const started = performance.now(), traceId = globalThis.crypto?.randomUUID?.() || `${Date.now().toString(16)}-${Math.random().toString(16).slice(2).padEnd(16,'0')}`;
  const readsGitCatalog = method !== 'GET' && ['/integrations/git-sync', '/integrations/git-sync/check', '/integrations/git-sync/preview'].includes(path);
  const response = await serviceFetch(`/api${path}`, { method, credentials: 'same-origin', signal,
    headers: {
      ...headers, ...mobileDeviceHeaders(path), 'X-Record-Trace': traceId, ...(method === 'GET' ? {} : { 'X-CSRF-Token': csrf }),
      ...(typeof navigator !== 'undefined' && /\bLingJi-Android\b/.test(navigator.userAgent) ? { 'X-LingJi-Client': 'android' } : {}),
    },
    ...(body === undefined ? {} : { body }) }, readsGitCatalog ? 125_000 : undefined).catch(error=>{
    trace('http.interrupted',{traceId,durationMs:performance.now()-started});
    throw error;
  });
  trace('http.received', {traceId,status:response.status,durationMs:performance.now()-started});
  const data = await readServiceJson<T & { error?: string }>(response, signal); if (!response.ok) throw new ApiError(typeof data.error === 'string' ? data.error : 'request_failed', response.status); return data;
}
export const messageOf = (error: unknown) => error instanceof Error ? error.message : '操作失败，请重试。';

function serviceSignal(source: AbortSignal | null | undefined, timeoutMs: number) {
  if (timeoutMs <= 0 || source?.aborted) return source ?? undefined;
  if (typeof AbortSignal.timeout === 'function' && (!source || typeof AbortSignal.any === 'function')) {
    const deadline = AbortSignal.timeout(timeoutMs);
    return source ? AbortSignal.any([source, deadline]) : deadline;
  }
  const controller = new AbortController();
  const abort = () => controller.abort(source?.reason);
  const timer = setTimeout(() => controller.abort(new DOMException('请求超时', 'TimeoutError')), timeoutMs);
  source?.addEventListener('abort', abort, { once: true });
  controller.signal.addEventListener('abort', () => {
    clearTimeout(timer);
    source?.removeEventListener('abort', abort);
  }, { once: true });
  return controller.signal;
}

export async function serviceFetch(input: RequestInfo | URL, init?: RequestInit, timeoutMs = 30000): Promise<Response> {
  const signal = serviceSignal(init?.signal, timeoutMs);
  try { return await fetch(input, { ...init, signal }); }
  catch (error) {
    if (init?.signal?.aborted || ((error as Error)?.name === 'AbortError' && !signal?.aborted)) throw error;
    throw new ApiError('service_unavailable', 0, { cause: signal?.reason ?? error });
  }
}
export async function readServiceJson<T>(response: Response, signal?: AbortSignal): Promise<T> {
  try {
    const data = await response.json();
    if (!data || typeof data !== 'object') throw new Error('invalid_json_shape');
    return data as T;
  }
  catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    throw new ApiError(response.status >= 500 || ['AbortError','TimeoutError'].includes((error as Error)?.name) ? 'service_unavailable' : 'invalid_response', response.status);
  }
}
