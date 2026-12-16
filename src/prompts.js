/**
 * 内置提示词版本号。内容有实质调整时递增，插件启动会把新内容同步到旧库中
 * 未被用户改动的内置提示词（见 store.seedBuiltinPrompts）。
 */
export const BUILTIN_PROMPTS_REV = 3

/** Built-in vulnerability audit prompts. Each one is scoped to a single class. */
export const BUILTIN_PROMPTS = [
  {
    name: 'SQL 注入',
    category: '注入',
    default_severity: 'critical',
    content: `审计目标：找出不可信输入进入 SQL 语法位置的路径。
检查清单：
1. 字符串拼接构造 SQL：SELECT / WHERE / ORDER BY / LIMIT、动态表名与列名。
2. ORM 与查询构建器：MyBatis \${}、JPA 原生查询、HQL、JdbcTemplate、QueryWrapper 拼接。
3. 无法参数化的位置是否白名单校验：动态排序、IN 子句、LIKE、存储过程、批量语句。
4. 输入来源：HTTP 参数、Header、Cookie、MQ、文件，以及写库后又拼回 SQL 的二次注入数据。
判定标准：不可信输入未参数化或未严格白名单就进入 SQL 语法位置。
误报排除：全部使用预编译参数，拼接值仅来自常量或可信枚举。
严重级别：可读写任意数据 critical；仅影响查询条件 high；受限场景 medium。`,
  },
  {
    name: '跨站脚本 XSS',
    category: '注入',
    default_severity: 'high',
    content: `审计目标：找出不可信输入未按上下文编码就进入 HTML / DOM / JavaScript 的路径。
检查清单：
1. 直接输出：innerHTML、outerHTML、document.write、dangerouslySetInnerHTML、v-html、th:utext。
2. 富文本与 Markdown 渲染是否关闭 HTML 过滤；上传的 SVG / HTML 是否被直接预览。
3. 属性与 URL 上下文：href / src / style / 事件处理器是否做协议与编码校验（javascript:、data:）。
4. 覆盖三类路径：反射型、存储型（留言、昵称、工单）、DOM 型（location.hash、referrer、postMessage）。
判定标准：不可信数据进入可执行上下文且缺少对应编码或净化。
误报排除：使用成熟净化库（如 DOMPurify）且配置正确，或输出经过严格白名单。
严重级别：存储型且影响已登录用户 high/critical；反射型 medium/high；纯 DOM 型 medium。`,
  },
  {
    name: '命令注入与代码执行',
    category: '注入',
    default_severity: 'critical',
    content: `审计目标：找出不可信输入进入系统命令、进程参数或动态代码执行的位置。
检查清单：
1. Runtime.exec、ProcessBuilder、system()、exec、popen、subprocess、child_process 调用。
2. 命令拼接、shell=True、未转义参数、管道与重定向符、bash -c / PowerShell 拼接。
3. 参数是否可注入选项（以 - 开头）、是否经白名单枚举。
4. 间接入口：文件名、URL、压缩包条目、日志内容被拼进命令。
5. 动态代码执行：eval、Function、脚本引擎；模板与表达式求值见「模板注入与表达式注入」。
判定标准：不可信输入能改变命令结构或执行任意代码。
误报排除：命令固定、参数以数组传递且经过白名单校验。
严重级别：可执行任意命令或代码 critical；仅能影响命令参数 high。`,
  },
  {
    name: '路径穿越与任意文件读写',
    category: '文件',
    default_severity: 'high',
    content: `审计目标：找出不可信输入控制文件路径、突破预期目录的位置。
检查清单：
1. 下载、读取、删除、预览、解压、写文件接口中的文件名 / 路径参数。
2. 绕过手法是否被处理：../ 与 ..\、URL 与双重编码、绝对路径、软链接、Windows 短文件名、空字节截断。
3. 是否 realpath 规范化后校验与允许根目录的前缀关系，而非仅 replace("../")。
4. 压缩包解压是否逐条目校验路径（Zip Slip）、是否限制条目数与解压后大小。
5. 日志、临时文件、配置文件的写入路径是否可被控制。
判定标准：可读取或写入预期目录之外的文件。
误报排除：路径来自服务端常量，或规范化后严格限制在允许目录内。
严重级别：任意文件读写 high/critical；仅可列举目录 medium。`,
  },
  {
    name: '不安全的反序列化',
    category: '反序列化',
    default_severity: 'critical',
    content: `审计目标：找出不可信数据进入反序列化、且缺少类型白名单的位置。
检查清单：
1. 原生反序列化：ObjectInputStream.readObject、XMLDecoder、XStream.fromXML、Hessian / Burlap、Kryo、FST、RMI。
2. JSON / YAML 绑定：Fastjson autoType / @type、Jackson enableDefaultTyping / @JsonTypeInfo、SnakeYAML load（未用 SafeConstructor）。
3. Cookie、Header、Session：Shiro RememberMe、Spring Session、Tomcat Session 持久化。
4. 中间件入口：Dubbo 报文、ActiveMQ OpenWire、Log4j 1.x SocketServer / Chainsaw、Logback 接收器。
5. 防护：关闭 autoType 或固定类型、XStream allowTypes 白名单、ObjectInputFilter、数据签名校验。
组件版本特征（命中仅为线索，仍需确认不可信数据可达入口）：
- Fastjson ≤1.2.80；Jackson-databind ≤2.12.6.1（更旧 ≤2.9.9.1）；SnakeYAML ≤1.32；Gson ≤2.8.8。
- XStream ≤1.4.17 / ≤1.4.14 / ≤1.4.19；Commons Collections 3.0–3.2.1；Commons BeanUtils ≤1.9.3。
- Shiro-core ≤1.2.4（RememberMe 硬编码密钥）、≤1.4.1；Dubbo 2.7.0–2.7.6；ActiveMQ-client ≤5.18.2。
- Log4j 1.x（SocketServer / Chainsaw）、Logback-core 1.3.0–1.3.13 与 1.4.0–1.4.13。
- Tomcat-embed-core ≤9.0.35、Spring-web ≤5.0.5、MySQL Connector/J ≤8.0.27。
判定标准：不可信输入能决定反序列化类型或触发已知 gadget 链。
误报排除：目标类型固定、数据经过签名校验，或已启用严格类型白名单且无绕过。
严重级别：可 RCE critical；仅 DoS medium；版本命中但入口不可达按 low 记录为组件风险。`,
  },
  {
    name: '认证与会话缺陷',
    category: '认证',
    default_severity: 'high',
    content: `审计目标：找出认证绕过、会话固定与凭证管理缺陷。
检查清单：
1. 登录、注册、找回密码、验证码：是否存在逻辑绕过、验证码可复用或可爆破、返回信息可枚举账号。
2. OAuth / SSO 回调：state 与 redirect_uri 是否校验、票据是否一次性、是否可伪造。
3. 会话令牌：是否安全随机、是否在 URL 传递、登录后是否轮换（防会话固定）、注销后是否失效。
4. JWT：alg=none、HS 与 RS 混用、签名未校验、缺少过期与吊销。
5. 密码与找回令牌：弱哈希或明文存储、令牌是否一次性且绑定用户；默认账号与记住我令牌是否可伪造。
判定标准：可不经预期认证流程获得身份或提升权限。
误报排除：统一认证中间件，令牌与找回流程实现规范。
严重级别：认证绕过或获取管理员权限 critical；令牌与会话加固缺失 high/medium；密码策略问题 medium。`,
  },
  {
    name: '服务端请求伪造 SSRF',
    category: '网络',
    default_severity: 'high',
    content: `审计目标：找出服务端使用不可信地址发起请求的位置。
检查清单：
1. 入口：Webhook、图片抓取、URL 预览、文件与配置导入、代理、远程资源拉取。
2. 协议限制：是否允许 file://、gopher://、dict://、ftp://。
3. 内网与元数据校验：127.0.0.1、10/8、172.16/12、192.168/16、169.254/16、::1、169.254.169.254，以及十进制 / 八进制 / IPv6 变体绕过。
4. 重定向跟随、DNS 重绑定、校验与请求使用不同解析库。
5. 响应是否回显（能否借回显读取内网内容）。
判定标准：不可信输入能控制服务端请求的目标地址。
误报排除：目标白名单固定且禁用重定向，或使用无回显的隔离代理。
严重级别：可访问云元数据或内网服务 high/critical；仅可探测外网 medium。`,
  },
  {
    name: '硬编码凭据与敏感信息泄露',
    category: '配置',
    default_severity: 'high',
    content: `审计目标：找出代码、配置、前端产物中泄露的凭据与敏感数据。
检查清单：
1. 数据库密码、API Key、AK/SK、JWT 签名密钥、私钥与证书口令。
2. 默认账号、调试开关、Swagger / Actuator / 管理后台未授权暴露。
3. 日志与异常响应中的令牌、身份证、手机号、完整请求体。
4. 环境与配置文件、CI 配置、Docker / K8s 清单、提交历史中的明文密钥。
5. 密钥与密文同库同配置存放，或用弱随机数生成密钥。
判定标准：明文凭据存在于可读取的代码 / 配置 / 日志中且可直接利用。
误报排除：示例值、测试假密钥、已吊销或空值。
严重级别：生产可用凭据 critical/high；调试信息泄露 medium。`,
  },
  {
    name: '加密与随机数缺陷',
    category: '加密',
    default_severity: 'medium',
    content: `审计目标：找出错误的密码学用法。
检查清单：
1. 已淘汰算法：MD5、SHA1、DES、3DES、RC4、ECB 模式、固定 IV 的 CBC。
2. 令牌、验证码、密钥使用 Math.random / Random / rand()。
3. IV / Salt 固定，密钥派生未用 PBKDF2 / scrypt / Argon2，密钥长度不足。
4. 只加密不校验完整性（无 MAC / AEAD）、RSA 无填充、自实现加密协议。
5. 证书与主机名校验被关闭（trustAll、verify=false、HostnameVerifier 返回 true）。
判定标准：原语或参数选择使机密性 / 完整性目标无法达成。
误报排除：仅用于非安全场景的校验和，或兼容旧数据的只读解密路径。
严重级别：密钥或令牌可预测、弱哈希存密码 high；一般算法降级 medium。`,
  },
  {
    name: '文件上传',
    category: '文件',
    default_severity: 'high',
    content: `审计目标：找出文件上传在校验、存储与后续处理上的缺陷。
检查清单：
1. 扩展名、Content-Type、文件头魔数是否同时校验且不可绕过。
2. 绕过手法：大小写混写、双扩展名（a.jpg.jsp）、%00 截断、::$DATA、.htaccess、白名单外的 SVG / HTML。
3. 文件名是否可被控制（../、绝对路径），是否重命名并随机化。
4. 存储目录是否 Web 可访问且可解析执行；对象存储是否公开直读。
5. 解析链风险：ImageIO、POI、PDFBox、FFmpeg、ImageMagick 被恶意文件触发；压缩包是否限制条目数与解压大小。
6. 访问响应是否带正确 Content-Type 与 Content-Disposition: attachment。
判定标准：上传内容可被执行、被浏览器渲染，或可借解析器造成进一步影响。
误报排除：白名单严格、重命名存储、目录不可执行且强制附件下载。
严重级别：上传 WebShell 或覆盖可执行文件 critical；HTML / SVG 存储型 XSS high；仅校验不严且无执行路径 medium。`,
  },
  {
    name: 'XXE 外部实体注入',
    category: '注入',
    default_severity: 'high',
    content: `审计目标：找出 XML 解析入口未禁用外部实体与外部 DTD 的位置。
检查清单：
1. 解析入口：DocumentBuilderFactory、SAXParserFactory、SAXReader（Dom4j）、XMLInputFactory（StAX）、Digester、TransformerFactory、JAXB Unmarshaller、XPath，以及 SOAP 报文、Office / SVG 解析、配置导入。
2. 是否显式设置：disallow-doctype-decl=true、external-general-entities=false、external-parameter-entities=false、load-external-dtd=false，并开启 FEATURE_SECURE_PROCESSING；StAX 需 SUPPORT_DTD=false 且禁用外部实体。
3. 是否混用未加固的默认工厂（newInstance() 未改配置）。
4. 入口是否外部可控：请求体、上传的 XML / Office 文件、MQ 消息。
5. 影响：file:// 读本地文件、http:// 探测内网与云元数据、参数实体膨胀 DoS。
组件与版本特征（命中仅为线索，仍需确认解析入口可达）：
- Oracle JDBC ojdbc 12.x / 19.x / 21.x（CVE-2021-2351）；Hutool ≤5.8.15（CVE-2023-33695，XmlUtil 默认不设防）。
- Apache POI ≤5.2.3（CVE-2024-26308，XSSF / SAX 解析）；Dom4j 1.x 的 SAXReader 默认允许 DTD；Digester / Betwixt 旧版本同样不设防。
判定标准：不可信 XML 能触发外部实体或外部 DTD 加载。
误报排除：解析器完整禁用 DOCTYPE 与外部实体，或仅解析服务端受控 XML。
严重级别：读本地文件或访问云元数据 high/critical；仅内网探测 medium/high；仅 DoS medium。`,
  },
  {
    name: '竞态与业务逻辑',
    category: '业务逻辑',
    default_severity: 'medium',
    content: `审计目标：找出并发与状态机缺陷导致的业务约束绕过。
检查清单：
1. 余额、库存、优惠券、积分、提现、下单的"检查—扣减"时间窗口。
2. 幂等缺失导致重复提交、重复领取、重复退款、重复回调。
3. 事务隔离级别、行锁 / 乐观锁、分布式锁的粒度与超时是否正确。
4. 价格、数量、角色、状态等关键字段是否由客户端提交并可篡改。
5. 支付回调与签名是否可伪造、重放或跳过验签。
判定标准：并发或重放可获得超出业务规则的收益或破坏数据一致性。
误报排除：存在唯一约束、原子更新、幂等键等可靠防护。
严重级别：直接资金损失 critical/high；状态不一致 medium。`,
  },
  {
    name: '依赖与供应链风险',
    category: '依赖',
    default_severity: 'medium',
    content: `审计目标：找出可被利用的第三方依赖与供应链风险。
检查清单：
1. 依赖清单中的已知高危版本：反序列化、表达式 / 模板、日志、上传、鉴权组件（版本特征见「不安全的反序列化」与「XXE 外部实体注入」）。
2. 依赖是否锁定版本、是否使用可被投毒的非官方源或私有仓库。
3. 构建脚本、postinstall、运行期动态下载并执行二进制的行为。
4. 反序列化 / 解析类库是否沿用默认不安全配置。
5. 来源不明或长期未维护的组件。
判定标准：依赖的已知漏洞或配置在本项目可达路径上可被触发。
误报排除：漏洞代码路径不可达，或已有缓解措施。
严重级别：可达 RCE critical/high；信息泄露 medium；仅版本过旧 low。`,
  },
  {
    name: '模板注入与表达式注入',
    category: '注入',
    default_severity: 'critical',
    content: `审计目标：找出不可信输入进入模板 / 表达式引擎求值的位置。
检查清单：
1. 服务端模板：Freemarker、Velocity、Thymeleaf（[[\${}]]、__\${}__ 预处理）、Jinja2、Twig 是否拼接用户输入为模板源码。
2. 用户输入进入模板变量后是否被二次渲染。
3. 表达式入口：SpEL（@Value、EvaluationContext）、OGNL、MVEL、Groovy、Nashorn / GraalJS。
4. 是否开启沙箱、是否限制危险类与反射访问。
5. 前端模板编译是否把用户输入当模板源码。
判定标准：不可信输入能改变模板 / 表达式结构并被服务端执行。
误报排除：仅作为数据变量传入且引擎默认转义，或模板内容固定。
严重级别：可执行任意表达式或命令 critical；仅能读取上下文变量 medium/high。`,
  },
  {
    name: '日志、异常与信息泄露',
    category: '配置',
    default_severity: 'low',
    content: `审计目标：找出通过错误信息、日志、调试接口泄露的内部信息。
检查清单：
1. 异常堆栈、SQL 错误、内网地址、框架版本直接返回给客户端。
2. 日志记录完整令牌、密码、Cookie 与个人敏感信息。
3. 调试端点、健康检查、指标接口无鉴权暴露内部状态。
4. 目录列表、备份文件、.git / .svn、编辑器临时文件可下载。
5. 响应头泄露版本信息，缺少安全响应头。
判定标准：泄露信息可辅助进一步攻击（定位版本、获取凭据、探测内网）。
误报排除：仅返回通用错误码，且日志已脱敏。
严重级别：可获取凭据或内网拓扑 medium/high；一般信息泄露 low。`,
  },
  {
    name: '越权访问与审批绕过',
    category: '访问控制',
    default_severity: 'high',
    content: `审计目标：找出只校验登录态、不校验数据归属或角色权限的接口，以及可绕过的审批流程。
检查清单：
1. 逐个核对按 id 定位资源的接口（详情、编辑、删除、导出、附件、订单、工单、审批单）是否校验归属（ownerId、userId、tenantId、orgId、deptId）。
2. 水平越权：仅凭登录态读写他人数据；归属校验依赖前端隐藏、客户端传 userId，或 id 为空时才校验而被绕过。
3. 垂直越权：管理端接口缺少角色中间件 / 注解 / 网关规则；role、isAdmin、permissions 等字段可由客户端提交落库。
4. 审批绕过：status / auditStatus / node、审批人与意见由客户端提交并直接更新；缺少状态机（仅 PENDING → APPROVED）与审批人校验，可重复或并发提交。
5. id 可预测性：自增、时间戳、可枚举编码可遍历；UUID / 雪花 ID / 加密 ID 不可预测。
6. 列表不传 userId 返回全量、批量导出、越权读取姓名 / 身份证号 / 手机号。
判定标准：可读写他人数据、访问管理员功能或跳过审批修改状态，且服务端缺少归属与角色校验。
误报排除：统一鉴权 + 数据范围拦截，归属按当前用户强制注入查询条件，状态流转由服务端状态机控制。
严重级别：
- 越权到管理员、读取身份三要素（姓名 / 身份证号 / 手机号）或批量导出他人敏感数据：critical/high。
- 水平读写他人业务数据且 id 可枚举、或绕过审批改为已通过：high。
- id 不可预测且无其他越权路径：low（记录为设计风险）。`,
  },
]
