.PHONY: test test-web test-tools serve

# 命令定义只在 package.json 维护一份,这里转发,避免两份测试清单漂移。
test:
	npm test

test-web:
	npm run test:web

test-tools:
	npm run test:tools

serve:
	npm run serve
