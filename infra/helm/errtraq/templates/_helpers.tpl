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

{{/* The archive image of the workloads that run the DuckDB engine (`imageVariant: archive`), by the same rules. */}}
{{- define "errtraq.archiveImage" -}}
{{- $image := .Values.archiveImage -}}
{{- $repository := required "archiveImage.repository is required for a workload that runs the archive engine" $image.repository -}}
{{- if $image.digest -}}
{{- printf "%s@%s" $repository $image.digest -}}
{{- else if and $image.tag (ne .Values.global.environment "production") -}}
{{- printf "%s:%s" $repository $image.tag -}}
{{- else -}}
{{- fail "archiveImage.digest is required (a tag is accepted only when global.environment is not production); pass --archive-image-digest to errtraq infra generate or set archiveImage.digest" -}}
{{- end -}}
{{- end -}}

{{/*
The cloud identity of a workload the stack marks `workloadIdentity: true` (K-D6: the archive role and
the API of a stack with an archive reach cloud storage through it, never through a static key). Renders
JSON ("{}" for any other workload) for `fromJson`. Fails the render without an identity, with an
unusable one, or when the workload holds anything that looks like a static credential.
*/}}
{{- define "errtraq.workloadIdentity" -}}
{{- $root := .root -}}
{{- $name := .name -}}
{{- $w := .workload -}}
{{- if $w.workloadIdentity -}}
{{- $id := default (dict) (index (default (dict) $root.Values.workloadIdentity) $name) -}}
{{- $mode := required (printf "workloadIdentity.%s.mode is required: the %s workload reaches cloud storage through a workload identity only (K-D6); set irsa, pod-identity or web-identity" $name $name) $id.mode -}}
{{- $region := required (printf "workloadIdentity.%s.region is required (the AWS region of the catalog and the bucket)" $name) $id.region -}}
{{- if and (ne $mode "pod-identity") (not $id.roleArn) -}}
{{- fail (printf "workloadIdentity.%s.roleArn is required for mode %s" $name $mode) -}}
{{- end -}}
{{- range $key := concat (keys $w.env) $w.secrets -}}
{{- if and (has "archive" $w.roles) (regexMatch "(^|_)(ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN|HMAC)(_|$)|^AWS_" $key) -}}
{{- fail (printf "the %s workload would receive %s, a static credential: workloads with a cloud identity use the identity only (K-D6)" $name $key) -}}
{{- end -}}
{{- end -}}
{{- toJson (dict "mode" $mode "region" $region "roleArn" (default "" $id.roleArn) "audience" (default "sts.amazonaws.com" $id.audience) "tokenExpirationSeconds" (default 3600 $id.tokenExpirationSeconds) "gcpServiceAccount" (default "" $id.gcpServiceAccount) "annotations" (default (dict) (get (default (dict) $id.serviceAccount) "annotations"))) -}}
{{- else -}}
{}
{{- end -}}
{{- end -}}

{{/* The ServiceAccount annotations an identity adds (IRSA role, GKE service account, extras). */}}
{{- define "errtraq.identityAnnotations" -}}
{{- $a := dict -}}
{{- if eq .mode "irsa" -}}{{- $_ := set $a "eks.amazonaws.com/role-arn" .roleArn -}}{{- end -}}
{{- if .gcpServiceAccount -}}{{- $_ := set $a "iam.gke.io/gcp-service-account" .gcpServiceAccount -}}{{- end -}}
{{- $a = merge $a (default (dict) .annotations) -}}
{{- toYaml $a -}}
{{- end -}}

{{/* Environment an identity adds to its container (the credential chain of the pod). */}}
{{- define "errtraq.identityEnv" -}}
- name: AWS_REGION
  value: {{ .region | quote }}
{{- if eq .mode "web-identity" }}
- name: AWS_ROLE_ARN
  value: {{ .roleArn | quote }}
- name: AWS_WEB_IDENTITY_TOKEN_FILE
  value: /var/run/secrets/errtraq/aws/token
- name: AWS_STS_REGIONAL_ENDPOINTS
  value: regional
{{- end }}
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

{{/* The operator's extra volumes, volumeMounts or env of one pod: the global list (`extraVolumes`, `extraVolumeMounts`, `extraEnv`) followed by the workload's own (`workloads.<id>.extra*`, `bootstrap.extra*`). Appended, never merged by name: a name used twice is refused, as is a name or path the chart owns. `kind` is volumes, volumeMounts or env; prints nothing when the list is empty. */}}
{{- define "errtraq.extra" -}}
{{- $root := .root -}}
{{- $w := .workload -}}
{{- $volumes := concat (default (list) $root.Values.extraVolumes) (default (list) $w.extraVolumes) -}}
{{- $mounts := concat (default (list) $root.Values.extraVolumeMounts) (default (list) $w.extraVolumeMounts) -}}
{{- $envs := concat (default (list) $root.Values.extraEnv) (default (list) $w.extraEnv) -}}
{{- $reservedVolumes := list "tmp" "errtraq-aws-token" "errtraq-issuer-tls" "errtraq-issuer-client-ca" -}}
{{- $reservedPaths := list "/tmp" "/var/run/errtraq" "/var/run/errtraq/issuer-tls" "/var/run/errtraq/issuer-client-ca" "/var/run/secrets/errtraq" "/var/run/secrets/errtraq/aws" -}}
{{- $seen := dict -}}
{{- range $v := $volumes -}}
{{- if has $v.name $reservedVolumes -}}{{- fail (printf "extraVolumes: the volume name %q belongs to the chart; choose another" $v.name) -}}{{- end -}}
{{- if hasKey $seen $v.name -}}{{- fail (printf "extraVolumes: the volume name %q is used twice (the global and the workload lists are appended, not merged)" $v.name) -}}{{- end -}}
{{- $_ := set $seen $v.name true -}}
{{- end -}}
{{- $paths := dict -}}
{{- range $m := $mounts -}}
{{- if not (hasKey $seen $m.name) -}}{{- fail (printf "extraVolumeMounts: %q names no entry of extraVolumes of this pod (global and workload lists together)" $m.name) -}}{{- end -}}
{{- if or (has (trimSuffix "/" $m.mountPath) $reservedPaths) (hasPrefix "/var/run/errtraq/" $m.mountPath) (hasPrefix "/var/run/secrets/errtraq/" $m.mountPath) (hasPrefix "/tmp/" $m.mountPath) -}}{{- fail (printf "extraVolumeMounts: the path %q is used by the chart; choose another" $m.mountPath) -}}{{- end -}}
{{- if hasKey $paths $m.mountPath -}}{{- fail (printf "extraVolumeMounts: the path %q is mounted twice" $m.mountPath) -}}{{- end -}}
{{- $_ := set $paths $m.mountPath true -}}
{{- end -}}
{{- $names := dict -}}
{{- range $k, $_ := $w.env -}}{{- $_ := set $names $k true -}}{{- end -}}
{{- range $k := $w.secrets -}}{{- $_ := set $names $k true -}}{{- end -}}
{{- range $k := list "ERRTRAQ_HOST" "ERRTRAQ_PORT" "ERRTRAQ_HEALTH_PORT" "AWS_REGION" "AWS_ROLE_ARN" "AWS_WEB_IDENTITY_TOKEN_FILE" "AWS_STS_REGIONAL_ENDPOINTS" -}}{{- $_ := set $names $k true -}}{{- end -}}
{{- range $e := $envs -}}
{{- if or (hasPrefix "ERRTRAQ_" $e.name) (hasKey $names $e.name) -}}{{- fail (printf "extraEnv: %q is set by the chart or the stack and cannot be overridden (ERRTRAQ_* and the names in workloads.<id>.env, secrets and the cloud identity are reserved)" $e.name) -}}{{- end -}}
{{- $_ := set $names $e.name true -}}
{{- end -}}
{{- if eq .kind "volumes" -}}{{- with $volumes }}{{ toYaml . }}{{- end -}}
{{- else if eq .kind "volumeMounts" -}}{{- with $mounts }}{{ toYaml . }}{{- end -}}
{{- else -}}{{- with $envs }}{{ toYaml . }}{{- end -}}
{{- end -}}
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

{{/* "true" when this workload is the token issuer and terminates TLS in its pod (issuer.tls.enabled): root context and workload. */}}
{{- define "errtraq.issuerTls" -}}
{{- if and (has "issuer" .workload.roles) .root.Values.issuer.tls.enabled -}}true{{- end -}}
{{- end -}}

{{/* Checks of issuer.tls that fail the render rather than expose an unusable or leaking issuer. */}}
{{- define "errtraq.issuerTlsChecks" -}}
{{- $tls := .Values.issuer.tls -}}
{{- $_ := required "issuer.tls.secretName is required: the kubernetes.io/tls Secret (tls.crt, tls.key) of the issuer's server certificate" $tls.secretName -}}
{{- if $tls.clientCa.enabled -}}
{{- if not (or $tls.clientCa.secretName $tls.clientCa.configMapName) -}}{{- fail "issuer.tls.clientCa needs secretName or configMapName: the CA the client certificates chain to" -}}{{- end -}}
{{- if and $tls.clientCa.secretName $tls.clientCa.configMapName -}}{{- fail "issuer.tls.clientCa takes secretName or configMapName, not both" -}}{{- end -}}
{{- end -}}
{{- $kind := .Values.exposure.kind -}}
{{- if and (eq $kind "ingress") (not (has $tls.expose (list "load-balancer" "node-port"))) -}}
{{- fail "an Ingress terminates TLS, so a client certificate would never reach the issuer pod: with exposure.kind ingress set issuer.tls.expose to load-balancer or node-port (the issuer is then left out of the Ingress)" -}}
{{- end -}}
{{- if and (eq $kind "gateway-api") (not $tls.expose) -}}
{{- fail "issuer.tls.expose is required with exposure.kind gateway-api: tls-route (a TLSRoute on a Passthrough listener), load-balancer or node-port" -}}
{{- end -}}
{{- if and (eq $tls.expose "tls-route") (ne $kind "gateway-api") -}}
{{- fail "issuer.tls.expose tls-route needs exposure.kind gateway-api" -}}
{{- end -}}
{{- if and (not $kind) $tls.expose (eq $tls.expose "tls-route") -}}
{{- fail "issuer.tls.expose tls-route needs exposure.kind gateway-api" -}}
{{- end -}}
{{- end -}}

{{/* One container; `command` is a list, `workload` the values block, `probes` selects the probe set, `identity` the decoded workload identity (or empty). */}}
{{- define "errtraq.container" -}}
{{- $w := .workload -}}
- name: {{ .name }}
  {{- if eq (default "" $w.imageVariant) "archive" }}
  image: {{ include "errtraq.archiveImage" .root | quote }}
  {{- else }}
  image: {{ include "errtraq.image" .root | quote }}
  {{- end }}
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
    {{- if .identity.mode }}
    {{- include "errtraq.identityEnv" .identity | nindent 4 }}
    {{- end }}
    {{- with (include "errtraq.extra" (dict "root" .root "workload" $w "kind" "env")) }}
    {{- . | nindent 4 }}
    {{- end }}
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
    {{- if eq (default "" .identity.mode) "web-identity" }}
    - name: errtraq-aws-token
      mountPath: /var/run/secrets/errtraq/aws
      readOnly: true
    {{- end }}
    {{- if include "errtraq.issuerTls" (dict "root" .root "workload" $w) }}
    {{- /* The issuer's server certificate and key, and the client CA: this pod only. */}}
    - name: errtraq-issuer-tls
      mountPath: /var/run/errtraq/issuer-tls
      readOnly: true
    {{- if .root.Values.issuer.tls.clientCa.enabled }}
    - name: errtraq-issuer-client-ca
      mountPath: /var/run/errtraq/issuer-client-ca
      readOnly: true
    {{- end }}
    {{- end }}
    {{- with (include "errtraq.extra" (dict "root" .root "workload" $w "kind" "volumeMounts")) }}
    {{- . | nindent 4 }}
    {{- end }}
{{- end -}}

{{/* `/tmp` of a pod: the chart default, or the workload's own (the archive engine keeps its home and spill files there). `identity` adds the audience-bound token of the web identity mode. */}}
{{- define "errtraq.volumes" -}}
- name: tmp
  emptyDir:
    sizeLimit: {{ default .root.Values.tmpSizeLimit .workload.tmpSizeLimit }}
{{- if eq (default "" .identity.mode) "web-identity" }}
{{- /* A projected token with its own audience, never the default API token. Mode 0644: the pod runs as a non-root user and no fsGroup is set. */}}
- name: errtraq-aws-token
  projected:
    defaultMode: 420
    sources:
      - serviceAccountToken:
          audience: {{ .identity.audience | quote }}
          expirationSeconds: {{ .identity.tokenExpirationSeconds }}
          path: token
{{- end }}
{{- if include "errtraq.issuerTls" (dict "root" .root "workload" .workload) }}
{{- /* Mode 0440 with the pod's fsGroup (deployment.yaml): the key is readable by the issuer's group only. */}}
- name: errtraq-issuer-tls
  secret:
    secretName: {{ .root.Values.issuer.tls.secretName | quote }}
    defaultMode: 288
    items:
      - key: tls.crt
        path: tls.crt
      - key: tls.key
        path: tls.key
{{- if .root.Values.issuer.tls.clientCa.enabled }}
{{- $ca := .root.Values.issuer.tls.clientCa }}
- name: errtraq-issuer-client-ca
  {{- if $ca.secretName }}
  secret:
    secretName: {{ $ca.secretName | quote }}
    defaultMode: 288
    items:
      - key: {{ $ca.key | quote }}
        path: ca.crt
  {{- else }}
  configMap:
    name: {{ $ca.configMapName | quote }}
    defaultMode: 288
    items:
      - key: {{ $ca.key | quote }}
        path: ca.crt
  {{- end }}
{{- end }}
{{- end }}
{{- with (include "errtraq.extra" (dict "root" .root "workload" .workload "kind" "volumes")) }}
{{ . }}
{{- end }}
{{- end -}}

{{- define "errtraq.imagePullSecrets" -}}
{{- with .Values.image.pullSecrets }}
imagePullSecrets:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- end -}}

{{- /* One Ingress for one host. The global exposure.annotations first, then exposure.hostAnnotations.<surface> for each surface on the host (a later surface wins). TLS lists this host only. */}}
{{- define "errtraq.ingress" -}}
{{- $root := .root }}
{{- $e := $root.Values.exposure }}
{{- $annotations := deepCopy ($e.annotations | default dict) }}
{{- range $surface := .surfaces }}
{{- $annotations = merge (deepCopy (get ($e.hostAnnotations | default dict) $surface | default dict)) $annotations }}
{{- end }}
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: {{ include "errtraq.fullname" $root }}{{ .suffix }}
  labels:
    app.kubernetes.io/name: {{ $root.Chart.Name }}
    app.kubernetes.io/instance: {{ $root.Release.Name }}
    app.kubernetes.io/managed-by: {{ $root.Release.Service }}
  {{- with $annotations }}
  annotations:
    {{- toYaml . | nindent 4 }}
  {{- end }}
spec:
  {{- with $e.className }}
  ingressClassName: {{ . }}
  {{- end }}
  {{- if $e.tlsSecretName }}
  tls:
    - hosts:
        - {{ .host }}
      secretName: {{ $e.tlsSecretName }}
  {{- end }}
  rules:
    - host: {{ .host }}
      http:
        paths:
          {{- range $p := .paths }}
          - path: {{ $p.path }}
            pathType: Prefix
            backend:
              service:
                name: {{ include "errtraq.workloadName" (dict "root" $root "name" $p.workload) }}
                port:
                  name: http
          {{- end }}
{{- end }}
