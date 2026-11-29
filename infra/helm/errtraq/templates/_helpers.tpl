{{/* Names, labels and the pod pieces every workload shares. */}}

{{- define "errtraq.fullname" -}}
{{- default .Release.Name .Values.fullnameOverride | trunc 40 | trimSuffix "-" -}}
{{- end -}}

{{- define "errtraq.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{/* Selector labels of one workload: root context and its id. */}}
{{- define "errtraq.selectorLabels" -}}
app.kubernetes.io/name: {{ .root.Chart.Name }}
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/component: {{ .name }}
{{- end -}}

{{- define "errtraq.labels" -}}
{{ include "errtraq.selectorLabels" . }}
app.kubernetes.io/managed-by: {{ .root.Release.Service }}
app.kubernetes.io/version: {{ .root.Chart.AppVersion | quote }}
helm.sh/chart: {{ include "errtraq.chart" .root }}
{{- end -}}

{{- define "errtraq.workloadName" -}}
{{- printf "%s-%s" (include "errtraq.fullname" .root) .name -}}
{{- end -}}

{{/* The image: by digest. A tag is accepted only outside production. */}}
{{- define "errtraq.image" -}}
{{- $image := .Values.image -}}
{{- $repository := required "image.repository is required" $image.repository -}}
{{- if $image.digest -}}
{{- printf "%s@%s" $repository $image.digest -}}
{{- else if and $image.tag (ne .Values.global.environment "production") -}}
{{- printf "%s:%s" $repository $image.tag -}}
{{- else -}}
{{- fail "image.digest is required (a tag is accepted only when global.environment is not production); pass --image-digest to errtraq infra generate or set image.digest" -}}
{{- end -}}
{{- end -}}

{{/* The Secret (name and key) that holds one secret env var. */}}
{{- define "errtraq.secretRef" -}}
{{- $secrets := .root.Values.secrets -}}
{{- $ref := default (dict) (index $secrets.refs .name) -}}
{{- if eq $secrets.mode "inline" -}}
name: {{ printf "%s-inline" (include "errtraq.fullname" .root) }}
key: {{ default .name $ref.key }}
{{- else -}}
name: {{ default (default (printf "%s-secrets" (required "stackName is required" .root.Values.stackName)) $secrets.defaultSecretName) $ref.secretName }}
key: {{ default .name $ref.key }}
{{- end -}}
{{- end -}}

{{/* Environment of one workload: literal entries, then secretKeyRef entries for the keys it holds only. */}}
{{- define "errtraq.env" -}}
{{- $root := .root -}}
{{- range $key, $value := .workload.env }}
- name: {{ $key }}
  value: {{ required (printf "%s is empty: the stack left it for the operator (set it with --set or a values file)" $key) $value | quote }}
{{- end }}
{{- range $name := .workload.secrets }}
- name: {{ $name }}
  valueFrom:
    secretKeyRef:
      {{- include "errtraq.secretRef" (dict "root" $root "name" $name) | nindent 6 }}
{{- end }}
{{- end -}}

{{/* The pod-level hardening every pod gets; compatible with the restricted Pod Security Standard. */}}
{{- define "errtraq.podSecurityContext" -}}
runAsNonRoot: true
runAsUser: {{ .Values.securityContext.runAsUser }}
runAsGroup: {{ .Values.securityContext.runAsUser }}
seccompProfile:
  type: RuntimeDefault
{{- end -}}

{{- define "errtraq.containerSecurityContext" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities:
  drop:
    - ALL
{{- end -}}

{{/* Scheduling pass-through shared by every pod. */}}
{{- define "errtraq.scheduling" -}}
{{- with .root.Values.nodeSelector }}
nodeSelector:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- if .architecture }}
{{- $selector := dict "kubernetes.io/arch" .architecture }}
{{- if not .root.Values.nodeSelector }}
nodeSelector:
  {{- toYaml $selector | nindent 2 }}
{{- end }}
{{- end }}
{{- with .root.Values.tolerations }}
tolerations:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with .root.Values.affinity }}
affinity:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- end -}}

{{/* One container; `command` is a list, `workload` the values block, `probes` selects the probe set. */}}
{{- define "errtraq.container" -}}
{{- $w := .workload -}}
- name: {{ .name }}
  image: {{ include "errtraq.image" .root | quote }}
  imagePullPolicy: {{ .root.Values.image.pullPolicy }}
  command:
    {{- toYaml .command | nindent 4 }}
  env:
    - name: ERRTRAQ_HOST
      value: "0.0.0.0"
    {{- if $w.port }}
    - name: ERRTRAQ_PORT
      value: {{ $w.port | quote }}
    - name: ERRTRAQ_HEALTH_PORT
      value: {{ add $w.port 1 | quote }}
    {{- end }}
    {{- include "errtraq.env" (dict "root" .root "workload" $w) | trim | nindent 4 }}
  {{- if $w.port }}
  ports:
    - name: http
      containerPort: {{ $w.port }}
      protocol: TCP
    - name: health
      containerPort: {{ add $w.port 1 }}
      protocol: TCP
  {{- end }}
  {{- if eq .probes "http" }}
  startupProbe:
    httpGet:
      path: /health
      port: health
    periodSeconds: 2
    failureThreshold: 30
  livenessProbe:
    httpGet:
      path: /health
      port: health
    periodSeconds: 10
    failureThreshold: 3
  readinessProbe:
    httpGet:
      path: /ready
      port: health
    periodSeconds: 10
    timeoutSeconds: 3
    failureThreshold: 3
  lifecycle:
    preStop:
      exec:
        command: ["sleep", {{ .root.Values.preStopSleepSeconds | quote }}]
  {{- else if eq .probes "heartbeat" }}
  {{- /* The pull loop touches /tmp/errtraq-alive every ten seconds; a stale file means a stuck process. */}}
  startupProbe:
    exec:
      command: ["sh", "-c", "test -f /tmp/errtraq-alive"]
    periodSeconds: 2
    failureThreshold: 30
  livenessProbe:
    exec:
      command: ["sh", "-c", "test $(( $(date +%s) - $(stat -c %Y /tmp/errtraq-alive) )) -lt 120"]
    periodSeconds: 30
    timeoutSeconds: 5
    failureThreshold: 3
  {{- end }}
  resources:
    {{- toYaml $w.resources | nindent 4 }}
  securityContext:
    {{- include "errtraq.containerSecurityContext" .root | nindent 4 }}
  volumeMounts:
    - name: tmp
      mountPath: /tmp
{{- end -}}

{{- define "errtraq.tmpVolume" -}}
- name: tmp
  emptyDir:
    sizeLimit: {{ .Values.tmpSizeLimit }}
{{- end -}}

{{- define "errtraq.imagePullSecrets" -}}
{{- with .Values.image.pullSecrets }}
imagePullSecrets:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- end -}}
