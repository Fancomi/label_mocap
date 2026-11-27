.PHONY: test test-web test-tools test-server serve serve-web

# 命令定义只在 package.json 维护一份,这里转发,避免两份测试清单漂移。
test:
	npm test

test-web:
	npm run test:web

test-tools:
	npm run test:tools

test-server:
	npm run test:server

serve:
	npm run serve

serve-web:
	npm run serve:web
